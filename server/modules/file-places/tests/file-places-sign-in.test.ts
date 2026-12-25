/** Signing in: keys, passphrases, passwords, one-time codes, and server keys. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

import ssh2 from 'ssh2';
import type { AuthContext } from 'ssh2';

import { hasSshd, makeKey, startProcess, startSshd, temporaryFolder } from '@/modules/file-places/tests/file-places-harness.js';

const skip = hasSshd ? false : 'needs OpenSSH\'s sshd';

/** A server that only signs people in and has one empty folder. `judge` gets each attempt. */
async function startFakeServer(t: TestContext, folder: string, judge: (attempt: AuthContext) => void): Promise<number> {
  const hostKey = path.join(folder, 'fake_host_key');
  makeKey(hostKey);
  const server = new ssh2.Server({ hostKeys: [fs.readFileSync(hostKey)] }, (client) => {
    client.on('error', () => undefined);
    client.on('authentication', judge);
    client.on('session', (accept) => accept().on('sftp', (acceptSftp) => {
      const sftp = acceptSftp();
      sftp.on('REALPATH', (id) => sftp.name(id, [{ filename: '/home/me', longname: '', attrs: {} as never }]));
      sftp.on('STAT', (id) => sftp.attrs(id, { mode: 0o40755, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 }));
    }));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  return (server.address() as AddressInfo).port;
}

async function setUp(t: TestContext) {
  const folder = temporaryFolder(t);
  const home = path.join(folder, 'home');
  fs.mkdirSync(home);
  const plugin = await startProcess(t, home);
  const connect = async (server: Record<string, unknown>) => {
    const { id } = await plugin.rpc('servers/save', { server: { host: '127.0.0.1', user: os.userInfo().username, ...server } });
    const first = await plugin.rpc('connect', { id });
    return {
      id,
      step: first.step,
      answer: async (answer: Record<string, unknown>) => (await plugin.rpc('connect/answer', { attemptId: first.attemptId, ...answer })).step,
    };
  };
  return { folder, home, connect, rpc: plugin.rpc };
}

test('a password: asked for, asked again when wrong, and never written down', async (t) => {
  const { folder, home, connect } = await setUp(t);
  const port = await startFakeServer(t, folder, (attempt) => (
    attempt.method === 'password' && attempt.password === 'hunter2!' ? attempt.accept() : attempt.reject(['password'])
  ));
  const { answer } = await connect({ port });
  assert.deepEqual(await answer({ accept: true }), { type: 'password', account: `${os.userInfo().username}@127.0.0.1`, retry: false });
  assert.equal((await answer({ secret: 'wrong' })).retry, true);
  assert.equal((await answer({ secret: 'hunter2!' })).type, 'connected');

  const stored = fs.readdirSync(home, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).join('\n');
  assert.ok(stored.includes('127.0.0.1') && !stored.includes('hunter2!'));
});

test('three wrong passwords end the attempt', async (t) => {
  const { folder, connect } = await setUp(t);
  const port = await startFakeServer(t, folder, (attempt) => attempt.reject(['password']));
  const { answer } = await connect({ port });
  await answer({ accept: true });
  await answer({ secret: '1' });
  await answer({ secret: '2' });
  const step = await answer({ secret: '3' });
  assert.deepEqual([step.type, /did not accept/.test(step.message)], ['failed', true]);
});

test('a password and then a one-time code', async (t) => {
  const { folder, connect } = await setUp(t);
  const port = await startFakeServer(t, folder, (attempt) => {
    if (attempt.method === 'password' && attempt.password === 'pw') attempt.reject(['keyboard-interactive'], true);
    else if (attempt.method === 'keyboard-interactive') {
      attempt.prompt([{ prompt: 'Code: ', echo: true }], 'Two-step', 'From your app', ([code]: string[]) => (code === '123456' ? attempt.accept() : attempt.reject()));
    } else attempt.reject(['password']);
  });
  const { answer } = await connect({ port });
  await answer({ accept: true });
  assert.deepEqual(await answer({ secret: 'pw' }), {
    type: 'prompts', title: 'Two-step', instructions: 'From your app', prompts: [{ prompt: 'Code: ', echo: true }],
  });
  assert.equal((await answer({ answers: ['123456'] })).type, 'connected');
});

test('a key with a passphrase', { skip }, async (t) => {
  const { folder, home, connect } = await setUp(t);
  const { port } = await startSshd(t, folder, home, 'open sesame');
  const { answer } = await connect({ port });
  assert.deepEqual(await answer({ accept: true }), { type: 'passphrase', key: 'id_ed25519', retry: false });
  assert.equal((await answer({ secret: 'wrong' })).retry, true);
  assert.equal((await answer({ secret: 'open sesame' })).type, 'connected');
});

test('a server key is asked about once, and a different one is refused', { skip }, async (t) => {
  const { folder, home, connect, rpc } = await setUp(t);
  const { port, child } = await startSshd(t, folder, home);
  const first = await connect({ port });
  assert.equal(first.step.type, 'hostKey');
  assert.match(first.step.fingerprint, /^SHA256:[\w+/]{43}$/);
  await first.answer({ accept: true });
  assert.equal((await rpc('connect', { id: first.id })).step.type, 'connected', 'not asked again');

  child.kill('SIGKILL');
  const other = path.join(folder, 'other');
  fs.mkdirSync(other);
  makeKey(path.join(other, 'fake_host_key'));
  const impostor = new ssh2.Server({ hostKeys: [fs.readFileSync(path.join(other, 'fake_host_key'))] }, (client) => {
    client.on('error', () => undefined);
    client.on('authentication', () => assert.fail('nothing is sent to it'));
  });
  await new Promise<void>((resolve) => { setTimeout(() => impostor.listen(port, '127.0.0.1', resolve), 200); });
  t.after(() => impostor.close());
  const { step } = await rpc('connect', { id: first.id });
  assert.equal(step.type, 'failed');
  assert.match(step.message, /not the one on file/);
});

test('saying no to a server key stores nothing and connects nowhere', { skip }, async (t) => {
  const { folder, home, connect, rpc } = await setUp(t);
  const { port } = await startSshd(t, folder, home);
  const first = await connect({ port });
  assert.equal((await first.answer({ accept: false })).type, 'failed');
  assert.equal((await rpc('connect', { id: first.id })).step.type, 'hostKey', 'asked again');
});

test('a server that cannot be reached, and a key file that is not there, say so', { skip }, async (t) => {
  const { folder, home, connect } = await setUp(t);
  assert.match((await connect({ port: 1 })).step.message, /refused/);
  const { port } = await startSshd(t, folder, home);
  const { answer } = await connect({ port, identityFile: '~/.ssh/nope' });
  assert.match((await answer({ accept: true })).message, /~\/\.ssh\/nope does not exist/);
});

test('~/.ssh/config: first value wins, patterns apply, jump hosts are marked', async () => {
  const { parseSshConfig } = await import('@/modules/file-places/process/servers.js');
  const servers = parseSshConfig([
    'Host web w2', '  HostName web.example.com', '  Port=2222', '  IdentityFile "~/.ssh/web key"',
    'Host inner', '  ProxyJump web', 'Host * !w2', '  User deploy', '  Port 22', '# Host commented',
  ].join('\n'), 'me');
  assert.deepEqual(servers.map(({ name, host, port, user, identityFile, unsupported }) => [name, host, port, user, identityFile, unsupported !== '']), [
    ['web', 'web.example.com', 2222, 'deploy', '~/.ssh/web key', false],
    ['w2', 'web.example.com', 2222, 'me', '~/.ssh/web key', false],
    ['inner', 'inner', 22, 'deploy', '', true],
  ]);
});

test('known_hosts: plain, hashed, patterns, ports and markers', async () => {
  const { findKnownKeys, judgeKey } = await import('@/modules/file-places/process/hostKeys.js');
  const { createHmac } = await import('node:crypto');
  const salt = Buffer.from('0123456789abcdefghij');
  const hashed = `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update('secret.example.com').digest('base64')}`;
  const key = Buffer.from('key').toString('base64');
  const text = [
    `example.com,10.0.0.1 ssh-ed25519 ${key} comment`, `[example.com]:2222 ssh-rsa ${key}`, `*.lan,!bad.lan ssh-rsa ${key}`,
    `${hashed} ssh-rsa ${key}`, `@cert-authority * ssh-rsa ${key}`, `@revoked old.example.com ssh-rsa ${key}`, '# comment',
  ].join('\n');
  const count = (host: string, port = 22) => findKnownKeys(text, host, port).length;
  assert.deepEqual([
    count('example.com'), count('EXAMPLE.com', 2222), count('example.com', 2200), count('nas.lan'), count('bad.lan'),
    count('secret.example.com'), count('other.example.com'),
  ], [1, 1, 0, 1, 0, 1, 0]);
  const blob = Buffer.from('key');
  assert.equal(judgeKey(findKnownKeys(text, 'example.com', 22), blob), 'trusted');
  assert.equal(judgeKey(findKnownKeys(text, 'example.com', 22), Buffer.from('other')), 'changed');
  assert.equal(judgeKey(findKnownKeys(text, 'old.example.com', 22), blob), 'revoked');
  assert.equal(judgeKey([], blob), 'new');
});
