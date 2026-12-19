import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import express from 'express';

import { agentQuestionsMcpRoutes } from '@/modules/agent-questions/index.js';
import { closeConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import {
  createDiscordNotificationsService,
  discordNotificationsService,
} from '@/modules/notifications/services/discord-notifications.service.js';
import { providerRuntimeService } from '@/modules/providers/index.js';

/**
 * An Antigravity question (CloudCLI's AskUserQuestion MCP tool) raises the
 * same "Question waiting" Discord notification as Claude's AskUserQuestion,
 * through the real provider runtime and the notification orchestrator. agy
 * is the providers module's fake (tests/fixtures/fake-agy.ts) first on PATH;
 * Discord is a local fake reached through the service's `rewriteDeliveryUrl`
 * seam, so nothing is ever posted to Discord.
 */

const FIXTURE_PATH = fileURLToPath(new URL('../../providers/tests/fixtures/fake-agy.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');

const findEnvKey = (name: string) =>
  Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase()) || name;

const QUESTIONS = [{
  question: 'Which database should the service use?',
  header: 'Database',
  options: [{ label: 'Postgres', description: 'Relational' }, { label: 'SQLite', description: 'One file' }],
  multiSelect: false,
}];

test('an Antigravity question posts "Question waiting" to Discord, without the question', async (t: TestContext) => {
  if (process.platform === 'win32') {
    t.skip('the fake agy wrapper is a shell script');
    return;
  }
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agent-question-notifications-'));
  const binDir = path.join(tempRoot, 'bin');
  const projectDir = path.join(tempRoot, 'project');
  await Promise.all([mkdir(binDir), mkdir(projectDir), mkdir(path.join(tempRoot, 'home'))]);
  await writeFile(path.join(binDir, 'agy'), `#!/bin/sh\nunset TSX_TSCONFIG_PATH\nexec "${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" "$@"\n`);
  await chmod(path.join(binDir, 'agy'), 0o755);

  // The MCP endpoint the question tool reaches, mounted as the server mounts it.
  const app = express();
  app.use('/api/agent-questions-mcp', express.json(), agentQuestionsMcpRoutes);
  const endpointServer = http.createServer(app);
  await new Promise<void>((resolve) => endpointServer.listen(0, '127.0.0.1', resolve));

  const posted: Array<Record<string, any>> = [];
  const discord = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      posted.push(JSON.parse(body));
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => discord.listen(0, '127.0.0.1', resolve));
  const discordUrl = `http://127.0.0.1:${(discord.address() as AddressInfo).port}`;
  const notifier = createDiscordNotificationsService({
    attemptTimeoutMs: 1000,
    retryDelaysMs: [20],
    rewriteDeliveryUrl: (url) => new URL(`${discordUrl}${url.pathname}${url.search}`),
  });
  // The orchestrator calls the production singleton; this hands each call to the test notifier.
  t.mock.method(discordNotificationsService, 'sendForEvent', notifier.sendForEvent);

  const pathKey = findEnvKey('PATH');
  const saved: Record<string, string | undefined> = {};
  const setEnv = (name: string, value: string | undefined) => {
    if (!(name in saved)) {
      saved[name] = process.env[name];
    }
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  };
  setEnv(pathKey, `${binDir}${path.delimiter}${process.env[pathKey] || ''}`);
  setEnv('HOME', path.join(tempRoot, 'home'));
  setEnv('ANTIGRAVITY_CLI_PATH', undefined);
  setEnv('FAKE_AGY_STATE', path.join(tempRoot, 'agy-state.json'));
  setEnv('FAKE_AGY_LOG', path.join(tempRoot, 'agy.jsonl'));
  setEnv('FAKE_AGY_SCENARIO', JSON.stringify({
    prompts: [[{ type: 'mcp_tool', id: 'call_q', tool: 'AskUserQuestion', args: { questions: QUESTIONS } }]],
  }));
  setEnv('CLOUDCLI_AGENT_QUESTIONS_MCP_URL', `http://127.0.0.1:${(endpointServer.address() as AddressInfo).port}/api/agent-questions-mcp`);
  setEnv('DATABASE_PATH', path.join(tempRoot, 'auth.db'));
  closeConnection();
  await initializeDatabase();

  try {
    const userId = Number(userDb.createUser('agy-question-user', 'x').id);
    sessionsDb.createAppSession('agy-question-session', 'antigravity', projectDir);
    notifier.saveConfig(userId, { url: `https://discord.com/api/webhooks/423456789012345678/${'Ab3_-'.repeat(13)}LAST` });

    const shown: Array<Record<string, any>> = [];
    await providerRuntimeService.run('antigravity', 'help me choose', {
      sessionId: 'agy-question-session',
      projectPath: projectDir,
      cwd: projectDir,
      model: 'gemini-4-neon',
      permissionMode: 'default',
    }, {
      userId,
      send(frame: unknown) {
        const record = frame as Record<string, any>;
        if (record.kind === 'permission_request') {
          shown.push(record);
          setTimeout(() => providerRuntimeService.resolveToolApproval(record.requestId, { allow: true, updatedInput: { answers: [['SQLite']] } }), 10);
        }
      },
      setSessionId() {},
    });

    assert.deepEqual(shown.map((frame) => frame.toolName), ['AskUserQuestion']);
    await new Promise((resolve) => setImmediate(resolve));
    await notifier.waitForIdle();
    const titles = posted.map((entry) => entry.embeds[0].title);
    assert.ok(titles.includes('Question waiting'), `posted: ${titles.join(', ')}`);
    const question = posted.find((entry) => entry.embeds[0].title === 'Question waiting')!;
    assert.equal(question.embeds[0].description, 'The agent asked you a question.');
    assert.equal(question.embeds[0].fields.find((field: { name: string }) => field.name === 'Agent')?.value, 'Antigravity');
    // The question itself never leaves CloudCLI.
    assert.doesNotMatch(JSON.stringify(posted), /Which database/);
  } finally {
    closeConnection();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    endpointServer.closeAllConnections();
    await new Promise<void>((resolve) => endpointServer.close(() => resolve()));
    await new Promise<void>((resolve) => discord.close(() => resolve()));
    await rm(tempRoot, { recursive: true, force: true });
  }
});
