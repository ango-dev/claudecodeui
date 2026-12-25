/** Shared by this folder's tests: the file-places process as CloudCLI starts it, and SSH servers to talk to. */

import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const PROCESS_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'process');
const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd', '/opt/homebrew/sbin/sshd'].find((file) => fs.existsSync(file));
export const hasSshd = Boolean(SSHD);

export const temporaryFolder = (t: TestContext): string => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-places-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
};

/** Answers are whatever the route answers; each test knows its own. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Rpc = (route: string, input?: Record<string, unknown>) => Promise<any>;

/** The process with the environment CloudCLI gives it, and a home folder of its own. */
export async function startProcess(t: TestContext, home: string): Promise<{ port: number; rpc: Rpc; child: ChildProcess }> {
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true, mode: 0o700 });
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(PROCESS_DIRECTORY, 'main.ts')], {
    cwd: PROCESS_DIRECTORY, env: { PATH: process.env.PATH, HOME: home, NODE_ENV: 'production', PLUGIN_NAME: 'cloudcli-files' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  const line = await new Promise<string>((resolve, reject) => {
    child.stdout.once('data', (data) => resolve(String(data)));
    child.once('exit', (code) => reject(new Error(`the process exited with ${code}`)));
  });
  const { port } = JSON.parse(line) as { port: number };
  const rpc: Rpc = async (route, input = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/${route}`, { method: 'POST', body: JSON.stringify(input) });
    const result = await response.json() as { ok: boolean; message: string; code: string; data: unknown };
    if (!result.ok) throw Object.assign(new Error(result.message), { code: result.code });
    return result.data;
  };
  return { port, rpc, child };
}

const freePort = () => new Promise<number>((resolve) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => resolve(port));
  });
});

export function makeKey(file: string, passphrase = '', type = 'ed25519'): void {
  execFileSync('ssh-keygen', ['-q', '-t', type, '-N', passphrase, '-f', file, '-C', 'test']);
}

/** A real OpenSSH server for this user, taking the key made at `<home>/.ssh/id_ed25519`. */
export async function startSshd(t: TestContext, folder: string, home: string, passphrase = '', extra: string[] = []): Promise<{ port: number; child: ChildProcess; hostKey: string }> {
  const port = await freePort();
  const hostKey = path.join(folder, 'host_key');
  makeKey(hostKey);
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true, mode: 0o700 });
  const clientKey = path.join(home, '.ssh', 'id_ed25519');
  makeKey(clientKey, passphrase);
  const config = path.join(folder, 'sshd_config');
  fs.writeFileSync(config, [
    `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${hostKey}`, `AuthorizedKeysFile ${clientKey}.pub`, 'StrictModes no',
    'PermitRootLogin yes', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'UsePAM no', 'PidFile none',
    'Subsystem sftp internal-sftp', ...extra, '',
  ].join('\n'));
  if (process.getuid?.() === 0) fs.mkdirSync('/run/sshd', { recursive: true });
  const child = spawn(SSHD!, ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise<void>((resolve, reject) => {
    let log = '';
    child.stderr.on('data', (data) => {
      log += data;
      if (log.includes('Server listening')) resolve();
    });
    child.once('exit', () => reject(new Error(`sshd did not start: ${log}`)));
  });
  return { port, child, hostKey };
}

export async function waitFor<T>(check: () => T | Promise<T>, what = 'it'): Promise<NonNullable<T>> {
  const end = Date.now() + 10_000;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`${what} did not happen in time`);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}
