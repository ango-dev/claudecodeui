import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import TOML from '@iarna/toml';

import { AntigravityMcpProvider } from '@/modules/providers/list/antigravity/antigravity-mcp.provider.js';
import { AntigravityPermissionsProvider } from '@/modules/providers/list/antigravity/antigravity-permissions.provider.js';
import { ClaudePermissionsProvider } from '@/modules/providers/list/claude/claude-permissions.provider.js';
import { readCodexToml, replaceCodexTomlTable, setCodexTomlRootKeys } from '@/modules/providers/list/codex/codex-config.js';
import { CodexMcpProvider } from '@/modules/providers/list/codex/codex-mcp.provider.js';
import {
  CodexPermissionsProvider,
  parseCodexCommandPrefix,
  printCodexRulesFile,
  readCodexRules,
} from '@/modules/providers/list/codex/codex-permissions.provider.js';
import { resolveCodexCli } from '@/modules/providers/list/codex/codex-cli.js';
import { providerPermissionsService } from '@/modules/providers/services/provider-permissions.service.js';
import { AppError, writeConfigFileAtomically } from '@/shared/utils.js';

/**
 * The config writers behind Settings -> Agents: Codex's `config.toml` and
 * `rules/`, agy's `settings.json` and `mcp_config.json`, Claude's
 * `settings.json`. Each must keep what it does not own (comments, unknown
 * keys, file mode), refuse input the agent would not accept, and never write
 * outside the agent's folder.
 */

const execFileAsync = promisify(execFile);

type Sandbox = { root: string; home: string; workspace: string; restore: () => void };

async function createSandbox(): Promise<Sandbox> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-config-writers-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(workspace, { recursive: true });

  const originalHomedir = os.homedir;
  const saved = { CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  (os as unknown as { homedir: () => string }).homedir = () => home;
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  return {
    root,
    home,
    workspace,
    restore: () => {
      (os as unknown as { homedir: () => string }).homedir = originalHomedir;
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    },
  };
}

async function withSandbox(run: (sandbox: Sandbox) => Promise<void>): Promise<void> {
  const sandbox = await createSandbox();
  try {
    await run(sandbox);
  } finally {
    sandbox.restore();
    await fs.rm(sandbox.root, { recursive: true, force: true });
  }
}

const isAppError = (code: string) => (error: unknown) => error instanceof AppError && error.code === code;

// ----------------- atomic writer -----------------

test('writeConfigFileAtomically keeps the file mode, writes through a symlinked file and leaves no temp file', async () => {
  await withSandbox(async ({ root }) => {
    const realFile = path.join(root, 'dotfiles', 'config.json');
    await fs.mkdir(path.dirname(realFile), { recursive: true });
    await fs.writeFile(realFile, '{}', { mode: 0o600 });
    const link = path.join(root, 'home', 'config.json');
    await fs.symlink(realFile, link);

    await writeConfigFileAtomically(link, '{"a":1}\n');

    assert.equal((await fs.lstat(link)).isSymbolicLink(), true, 'the link stays a link');
    assert.equal(await fs.readFile(realFile, 'utf8'), '{"a":1}\n');
    assert.equal((await fs.stat(realFile)).mode & 0o777, 0o600);
    assert.deepEqual((await fs.readdir(path.dirname(realFile))).filter((name) => name.endsWith('.tmp')), []);
  });
});

test('writeConfigFileAtomically refuses a target that resolves outside the allowed folder, before creating anything', async () => {
  await withSandbox(async ({ root, workspace }) => {
    const elsewhere = path.join(root, 'elsewhere');
    await fs.mkdir(elsewhere);
    // A project whose `.agents` folder is a link to somewhere else.
    await fs.symlink(elsewhere, path.join(workspace, '.agents'));

    await assert.rejects(
      writeConfigFileAtomically(path.join(workspace, '.agents', 'nested', 'mcp_config.json'), '{}', { allowedRoot: workspace }),
      isAppError('CONFIG_PATH_OUTSIDE_ROOT'),
    );
    await assert.rejects(
      writeConfigFileAtomically(path.join(workspace, '..', 'escape.json'), '{}', { allowedRoot: workspace }),
      isAppError('CONFIG_PATH_OUTSIDE_ROOT'),
    );
    assert.deepEqual(await fs.readdir(elsewhere), [], 'no folder was created through the link');
    await assert.rejects(fs.stat(path.join(root, 'escape.json')));
  });
});

// ----------------- Codex config.toml -----------------

const CODEX_CONFIG_WITH_COMMENTS = `# My Codex settings
model = "gpt-6.3" # the default model

# Approvals, by hand
approval_policy = "on-request"

[mcp_servers.docs]
# docs server, keep
command = "npx"
args = ["-y", "docs-mcp"]
startup_timeout_sec = 30

[mcp_servers.docs.env]
TOKEN = "t"

# Profiles below
[profiles.fast]
model = "gpt-mini"
`;

test('Codex config.toml: replacing one MCP table keeps comments, other tables and its own unknown keys', async () => {
  await withSandbox(async ({ home }) => {
    const configPath = path.join(home, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, CODEX_CONFIG_WITH_COMMENTS);

    const provider = new CodexMcpProvider();
    await provider.upsertServer({ name: 'docs', scope: 'user', transport: 'stdio', command: 'node', args: ['docs.js'] });
    await provider.upsertServer({ name: 'api', scope: 'user', transport: 'http', url: 'https://api.example.com/mcp', headers: { 'X-Key': 'k' } });

    const text = await fs.readFile(configPath, 'utf8');
    for (const kept of ['# My Codex settings', '# the default model', '# Approvals, by hand', '# Profiles below', '[profiles.fast]']) {
      assert.ok(text.includes(kept), `keeps ${kept}`);
    }
    const parsed = TOML.parse(text) as Record<string, any>;
    assert.equal(parsed.model, 'gpt-6.3');
    assert.equal(parsed.profiles.fast.model, 'gpt-mini');
    assert.deepEqual(parsed.mcp_servers.docs, { command: 'node', args: ['docs.js'], startup_timeout_sec: 30 });
    assert.deepEqual(parsed.mcp_servers.api, { url: 'https://api.example.com/mcp', http_headers: { 'X-Key': 'k' } });

    await provider.removeServer({ name: 'docs', scope: 'user' });
    const afterRemove = TOML.parse(await fs.readFile(configPath, 'utf8')) as Record<string, any>;
    assert.deepEqual(Object.keys(afterRemove.mcp_servers), ['api']);
    assert.ok((await fs.readFile(configPath, 'utf8')).includes('# Profiles below'));
  });
});

test('Codex config.toml: a shape the line edit cannot follow still ends up correct', () => {
  // The server is defined with dotted keys at the top level, not as a table.
  const text = 'mcp_servers.docs.command = "npx"\nmodel = "m"\n';
  const document = { text, data: TOML.parse(text) as Record<string, unknown> };
  const edited = replaceCodexTomlTable(document, ['mcp_servers', 'docs'], { command: 'node' });
  assert.deepEqual(TOML.parse(edited), { mcp_servers: { docs: { command: 'node' } }, model: 'm' });
});

test('Codex config.toml: top-level defaults are set in place, added before the first table and removed', () => {
  const document = { text: CODEX_CONFIG_WITH_COMMENTS, data: TOML.parse(CODEX_CONFIG_WITH_COMMENTS) as Record<string, unknown> };
  const edited = setCodexTomlRootKeys(document, { approval_policy: 'never', sandbox_mode: 'read-only' });
  const parsed = TOML.parse(edited) as Record<string, any>;
  assert.equal(parsed.approval_policy, 'never');
  assert.equal(parsed.sandbox_mode, 'read-only');
  assert.equal(parsed.mcp_servers.docs.startup_timeout_sec, 30, 'tables are untouched');
  assert.ok(edited.includes('# Approvals, by hand'));
  assert.ok(edited.indexOf('sandbox_mode') < edited.indexOf('[mcp_servers.docs]'), 'a new key stays top-level');

  const removed = setCodexTomlRootKeys({ text: edited, data: parsed }, { approval_policy: undefined });
  assert.equal((TOML.parse(removed) as Record<string, unknown>).approval_policy, undefined);
});

test('Codex config.toml: an unparseable file is refused and left as it was', async () => {
  await withSandbox(async ({ home }) => {
    const configPath = path.join(home, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, 'model = "unterminated\n');

    await assert.rejects(
      new CodexMcpProvider().upsertServer({ name: 'x', scope: 'user', transport: 'stdio', command: 'node' }),
      isAppError('CONFIG_FILE_INVALID'),
    );
    await assert.rejects(new CodexPermissionsProvider().write({ defaults: { approval_policy: 'never' } }), isAppError('CONFIG_FILE_INVALID'));
    assert.equal(await fs.readFile(configPath, 'utf8'), 'model = "unterminated\n');
  });
});

test('Codex MCP: a project-scope server is written into the workspace and nowhere else', async () => {
  await withSandbox(async ({ root, workspace }) => {
    const elsewhere = path.join(root, 'elsewhere');
    await fs.mkdir(elsewhere);
    await fs.symlink(elsewhere, path.join(workspace, '.codex'));

    await assert.rejects(
      new CodexMcpProvider().upsertServer({ name: 'x', scope: 'project', workspacePath: workspace, transport: 'stdio', command: 'node' }),
      isAppError('CONFIG_PATH_OUTSIDE_ROOT'),
    );
    assert.deepEqual(await fs.readdir(elsewhere), []);
  });
});

// ----------------- Codex rules -----------------

test('Codex rules: command prefixes become prefix_rule calls and read back the same', () => {
  const rules = { allow: ['git status', 'npm run "my script"'], ask: ['npm publish'], deny: ['rm -rf'] };
  const file = printCodexRulesFile(rules);
  assert.match(file, /prefix_rule\(pattern = \["git", "status"\], decision = "allow"\)/);
  assert.match(file, /prefix_rule\(pattern = \["npm", "publish"\], decision = "prompt"\)/);
  assert.match(file, /prefix_rule\(pattern = \["rm", "-rf"\], decision = "forbidden"\)/);
  assert.deepEqual(readCodexRules(file), rules);
  assert.deepEqual(parseCodexCommandPrefix('echo "a \\"q\\" b"'), ['echo', 'a "q" b']);
});

test('Codex rules: invalid prefixes are rejected', () => {
  for (const rule of ['', '   ', 'git "status', 'ls\u0007', 'x '.repeat(40)]) {
    assert.throws(() => parseCodexCommandPrefix(rule), isAppError('INVALID_PERMISSION_RULE'), JSON.stringify(rule));
  }
});

test('Codex permissions: rules go to rules/cloudcli.rules, defaults to config.toml, other rule files are shown read-only', async () => {
  await withSandbox(async ({ home }) => {
    const codexHome = path.join(home, '.codex');
    await fs.mkdir(path.join(codexHome, 'rules'), { recursive: true });
    await fs.writeFile(path.join(codexHome, 'rules', 'default.rules'), 'prefix_rule(pattern=["cargo", "test"], decision="allow")\n');
    await fs.writeFile(path.join(codexHome, 'config.toml'), '# mine\nmodel = "m"\n');

    const provider = new CodexPermissionsProvider();
    const result = await provider.write({
      rules: { allow: ['git status', 'git status'], deny: ['rm -rf'] },
      defaults: { approval_policy: 'never', sandbox_mode: null },
    });

    assert.deepEqual(result.rules, { allow: ['git status'], ask: [], deny: ['rm -rf'] });
    assert.deepEqual(result.defaults, { approval_policy: 'never', sandbox_mode: null });
    assert.deepEqual(result.externalSources.map((source) => [source.id, source.allow]), [['default.rules', ['cargo test']]]);
    assert.equal(
      await fs.readFile(path.join(codexHome, 'rules', 'default.rules'), 'utf8'),
      'prefix_rule(pattern=["cargo", "test"], decision="allow")\n',
      'Codex\'s own rules file is never written',
    );
    assert.ok((await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8')).startsWith('# mine\n'));

    await assert.rejects(provider.write({ defaults: { approval_policy: 'sometimes' } }), isAppError('INVALID_PERMISSION_DEFAULT'));
    await assert.rejects(provider.write({ rules: { allow: ['ok', 'bad "quote'] } }), isAppError('INVALID_PERMISSION_RULE'));
    assert.deepEqual((await provider.read()).rules?.allow, ['git status'], 'a rejected write changes nothing');
  });
});

test('Codex rules: the printed file is accepted by `codex execpolicy check`', async (t) => {
  const cli = resolveCodexCli();
  const rulesDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-rules-'));
  try {
    const rulesPath = path.join(rulesDirectory, 'cloudcli.rules');
    await fs.writeFile(rulesPath, printCodexRulesFile({ allow: ['git status'], ask: ['npm publish'], deny: ['rm -rf'] }));
    const check = async (...command: string[]) => {
      if (!cli) {
        throw new Error('no Codex CLI');
      }
      // The native binary directly: the npm launcher would set up PATH helpers in CODEX_HOME.
      const { stdout } = await execFileAsync(cli.executablePath, ['execpolicy', 'check', '--rules', rulesPath, ...command], {
        env: { ...process.env, CODEX_HOME: rulesDirectory },
        timeout: 20_000,
      });
      return (JSON.parse(stdout) as { decision?: string }).decision;
    };
    let decision: string | undefined;
    try {
      decision = await check('git', 'status', '-s');
    } catch (error) {
      t.skip(`codex is not runnable here: ${(error as Error).message}`);
      return;
    }
    assert.equal(decision, 'allow');
    assert.equal(await check('npm', 'publish'), 'prompt');
    assert.equal(await check('rm', '-rf', '/'), 'forbidden');
  } finally {
    await fs.rm(rulesDirectory, { recursive: true, force: true });
  }
});

// ----------------- Antigravity settings.json and mcp_config.json -----------------

test('Antigravity permissions: rules and toolPermission are edited in settings.json, keeping comments and other keys', async () => {
  await withSandbox(async ({ home }) => {
    const settingsPath = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, '{\n  // my theme\n  "colorScheme": "dark",\n  "permissions": { "allow": ["command(ls)"], "sandbox": true }\n}\n', { mode: 0o600 });

    const provider = new AntigravityPermissionsProvider();
    const result = await provider.write({
      rules: { allow: ['command(git status)', 'read_url(github.com)'], deny: ['command(rm -rf)'] },
      defaults: { toolPermission: 'strict' },
    });

    assert.deepEqual(result.rules, { allow: ['command(git status)', 'read_url(github.com)'], ask: [], deny: ['command(rm -rf)'] });
    assert.deepEqual(result.defaults, { toolPermission: 'strict' });
    const text = await fs.readFile(settingsPath, 'utf8');
    assert.ok(text.includes('// my theme'));
    assert.ok(text.includes('"colorScheme": "dark"'));
    assert.ok(text.includes('"sandbox": true'), 'unknown keys inside permissions survive');
    assert.equal((await fs.stat(settingsPath)).mode & 0o777, 0o600);

    const cleared = await provider.write({ defaults: { toolPermission: null } });
    assert.equal(cleared.defaults.toolPermission, null);
    assert.ok(!(await fs.readFile(settingsPath, 'utf8')).includes('toolPermission'));
  });
});

test('Antigravity permissions: invalid rules, values and files are refused without writing', async () => {
  await withSandbox(async ({ home }) => {
    const provider = new AntigravityPermissionsProvider();
    for (const rule of ['git status', 'allow(*)', 'unsandboxed(ls)', 'command()']) {
      await assert.rejects(provider.write({ rules: { allow: [rule] } }), isAppError('INVALID_PERMISSION_RULE'), rule);
    }
    await assert.rejects(provider.write({ defaults: { toolPermission: 'yolo' } }), isAppError('INVALID_PERMISSION_DEFAULT'));
    await assert.rejects(fs.stat(path.join(home, '.gemini')), 'nothing was created');

    const settingsPath = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, '{ "broken": ');
    await assert.rejects(provider.write({ rules: { allow: ['command(ls)'] } }), isAppError('CONFIG_FILE_INVALID'));
    assert.equal(await fs.readFile(settingsPath, 'utf8'), '{ "broken": ');
  });
});

test('Antigravity MCP: edits keep comments in mcp_config.json and only touch the changed entry', async () => {
  await withSandbox(async ({ home }) => {
    const configPath = path.join(home, '.gemini', 'config', 'mcp_config.json');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, '{\n  // servers\n  "mcpServers": {\n    "keep": { "command": "a", "disabled": true, },\n  },\n}\n', { mode: 0o600 });

    const provider = new AntigravityMcpProvider();
    await provider.upsertServer({ name: 'web', scope: 'user', transport: 'http', url: 'https://x.example/mcp' });
    let text = await fs.readFile(configPath, 'utf8');
    assert.ok(text.includes('// servers'));
    assert.ok(text.includes('"disabled": true'));
    assert.ok(text.includes('"serverUrl": "https://x.example/mcp"'));
    assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600);

    await provider.removeServer({ name: 'web', scope: 'user' });
    text = await fs.readFile(configPath, 'utf8');
    assert.ok(!text.includes('x.example'));
    assert.ok(text.includes('"keep"'));
  });
});

// ----------------- Claude settings.json -----------------

test('Claude permissions: defaultMode is written into ~/.claude/settings.json; tool lists stay preferences', async () => {
  await withSandbox(async ({ home }) => {
    const settingsPath = path.join(home, '.claude', 'settings.json');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls:*)'] } }, null, 2));

    const provider = new ClaudePermissionsProvider();
    const result = await provider.write({ defaults: { defaultMode: 'acceptEdits' } });
    assert.equal(result.rules, null);
    assert.equal(result.defaults.defaultMode, 'acceptEdits');
    assert.deepEqual(result.externalSources.find((source) => source.id === 'user')?.allow, ['Bash(ls:*)']);
    const written = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, any>;
    assert.deepEqual(written, { model: 'opus', permissions: { allow: ['Bash(ls:*)'], defaultMode: 'acceptEdits' } });

    await assert.rejects(provider.write({ rules: { allow: ['Read'] } }), isAppError('PERMISSION_RULES_NOT_FILE_BACKED'));
    await assert.rejects(provider.write({ defaults: { defaultMode: 'whatever' } }), isAppError('INVALID_PERMISSION_DEFAULT'));
  });
});

test('the permissions service refuses what the capability matrix shows disabled', async () => {
  await withSandbox(async () => {
    await assert.rejects(
      providerPermissionsService.writePermissionSettings('claude', { rules: { ask: ['Read'] } }),
      isAppError('PERMISSION_SETTING_NOT_SUPPORTED'),
    );
    await assert.rejects(
      providerPermissionsService.writePermissionSettings('antigravity', { defaults: { approval_policy: 'never' } }),
      isAppError('PERMISSION_SETTING_NOT_SUPPORTED'),
    );
    const codex = await providerPermissionsService.writePermissionSettings('codex', { rules: { ask: ['npm publish'] } });
    assert.deepEqual(codex.rules?.ask, ['npm publish']);
  });
});

test('readCodexToml reads a missing file as empty', async () => {
  await withSandbox(async ({ home }) => {
    assert.deepEqual(await readCodexToml(path.join(home, 'nope', 'config.toml')), { text: '', data: {} });
  });
});
