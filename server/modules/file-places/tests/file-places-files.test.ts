/** Everything after signing in, against a real OpenSSH server. */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

import type { SFTPWrapper, Stats } from 'ssh2';
import WebSocket from 'ws';

import { hasSshd, startProcess, startSshd, temporaryFolder, waitFor } from '@/modules/file-places/tests/file-places-harness.js';
import type { Rpc } from '@/modules/file-places/tests/file-places-harness.js';
import type { PlaceEntry, PlaceTransfer, PlaceUploadServerMessage } from '@/shared/types.js';

const skip = hasSshd ? false : 'needs OpenSSH\'s sshd';

/** A plugin connected to a server, with a project folder and a folder on the server. */
async function connected(t: TestContext, sshdOptions: string[] = []) {
  const folder = temporaryFolder(t);
  const [home, project, remote] = ['home', 'project', 'remote'].map((name) => path.join(folder, name));
  for (const place of [home, project, remote]) fs.mkdirSync(place);
  const sshd = await startSshd(t, folder, home, '', sshdOptions);
  const plugin = await startProcess(t, home);
  const { id } = await plugin.rpc('servers/save', {
    server: { name: 'Test', host: '127.0.0.1', port: sshd.port, user: os.userInfo().username, startPath: remote },
  });
  let { attemptId, step } = await plugin.rpc('connect', { id });
  assert.equal(step.type, 'hostKey');
  ({ step } = await plugin.rpc('connect/answer', { attemptId, accept: true }));
  assert.equal(step.type, 'connected', step.message);
  assert.equal(step.path, remote);
  const { connectionId } = step;
  const rpc: Rpc = (route, input = {}) => plugin.rpc(route, { connectionId, root: project, ...input });
  const ended = (started: PlaceTransfer) => waitFor(async () => ((await rpc('transfers')) as PlaceTransfer[]).find(({ id: other, state }) => (
      other === started.id && !['waiting', 'scanning', 'running'].includes(state)
    )), 'the transfer');
  const transfer = async (input: Record<string, unknown>): Promise<Partial<PlaceTransfer> & { conflicts?: string[] }> => {
    const { transfer: started, conflicts } = await rpc('transfer/start', input);
    return conflicts ? { conflicts } : ended(started);
  };
  /** The processes serving this connection: children of the listener. */
  const sessions = () => execFileSync('pgrep', ['-P', String(sshd.child.pid)]).toString().trim().split('\n').map(Number);
  return { ...plugin, rpc, transfer, ended, sessions, connectionId, project, remote, folder, sshd };
}

const write = (file: string, content: string | Buffer, mode?: number) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode) fs.chmodSync(file, mode);
};
const read = (...parts: string[]) => fs.readFileSync(path.join(...parts));
const leftovers = (folder: string) => fs.readdirSync(folder, { recursive: true }).filter((name) => String(name).endsWith('.part'));

test('a folder goes to the server and back unchanged', { skip }, async (t) => {
  const { transfer, project, remote, rpc } = await connected(t);
  const big = crypto.randomBytes(5 * 1024 * 1024 + 17);
  write(path.join(project, 'site', 'big.bin'), big);
  write(path.join(project, 'site', 'empty'), '');
  write(path.join(project, 'site', 'bin', 'run.sh'), '#!/bin/sh\n', 0o755);
  write(path.join(project, 'site', 'naïve – file\'s "name".txt'), 'text');
  for (let i = 0; i < 60; i += 1) write(path.join(project, 'site', 'many', `${i}.txt`), String(i));

  const up = await transfer({ direction: 'toServer', sources: [path.join(project, 'site')], destination: remote });
  assert.deepEqual([up.state, up.filesDone, up.filesTotal, up.errors], ['done', 64, 64, []]);
  assert.equal(up.bytesDone, up.bytesTotal);
  assert.ok(read(remote, 'site', 'big.bin').equals(big));
  assert.equal(fs.statSync(path.join(remote, 'site', 'bin', 'run.sh')).mode & 0o777, 0o755);

  fs.renameSync(path.join(project, 'site'), path.join(project, 'original'));
  const down = await transfer({ direction: 'toProject', sources: [path.join(remote, 'site')], destination: project });
  assert.equal(down.state, 'done');
  assert.ok(read(project, 'site', 'big.bin').equals(big));
  assert.equal(String(read(project, 'site', 'many', '59.txt')), '59');
  assert.deepEqual([...leftovers(project), ...leftovers(remote)], []);

  const { entries } = await rpc('list', { path: path.join(remote, 'site') });
  assert.deepEqual(entries.map(({ name, kind }: PlaceEntry) => [name, kind]).sort(), [
    ['big.bin', 'file'], ['bin', 'dir'], ['empty', 'file'], ['many', 'dir'], ['naïve – file\'s "name".txt', 'file'],
  ]);
});

test('names already there are asked about; replacing keeps the mode, skipping keeps the file', { skip }, async (t) => {
  const { transfer, project, remote } = await connected(t);
  write(path.join(project, 'a.txt'), 'new');
  write(path.join(remote, 'a.txt'), 'old', 0o600);
  const input = { direction: 'toServer', sources: [path.join(project, 'a.txt')], destination: remote };

  assert.deepEqual(await transfer(input), { conflicts: ['a.txt'] });
  assert.equal(String(read(remote, 'a.txt')), 'old');
  assert.equal((await transfer({ ...input, conflict: 'skip' })).skipped, 1);
  assert.equal(String(read(remote, 'a.txt')), 'old');
  assert.equal((await transfer({ ...input, conflict: 'replace' })).state, 'done');
  assert.equal(String(read(remote, 'a.txt')), 'new');
  assert.equal(fs.statSync(path.join(remote, 'a.txt')).mode & 0o777, 0o600);
});

test('replacing a link writes the file it points at', { skip }, async (t) => {
  const { transfer, project, remote } = await connected(t);
  write(path.join(project, 'current'), 'new');
  write(path.join(remote, 'releases', '1'), 'old');
  fs.symlinkSync('releases/1', path.join(remote, 'current'));
  await transfer({ direction: 'toServer', sources: [path.join(project, 'current')], destination: remote, conflict: 'replace' });
  assert.ok(fs.lstatSync(path.join(remote, 'current')).isSymbolicLink());
  assert.equal(String(read(remote, 'releases', '1')), 'new');
});

test('a download never leaves the project, whatever links are in the way', { skip }, async (t) => {
  const { transfer, rpc, project, remote, folder } = await connected(t);
  write(path.join(folder, 'outside', 'secret'), 'secret');
  fs.symlinkSync(path.join(folder, 'outside'), path.join(project, 'way-out'));
  fs.symlinkSync(path.join(folder, 'outside', 'secret'), path.join(project, 'file-out'));
  write(path.join(remote, 'way-out', 'secret'), 'overwritten');
  write(path.join(remote, 'file-out'), 'overwritten');

  const result = await transfer({
    direction: 'toProject', sources: [path.join(remote, 'way-out'), path.join(remote, 'file-out')], destination: project, conflict: 'replace',
  });
  assert.equal(result.state, 'failed');
  assert.match(result.errors?.[0].message ?? '', /outside the project/);
  assert.equal(String(read(folder, 'outside', 'secret')), 'secret');
  await assert.rejects(rpc('list', { side: 'project', path: path.join(project, '..') }), /outside the project/);
  await assert.rejects(rpc('list', { side: 'project', path: path.join(project, 'way-out') }), /outside the project/);
  await assert.rejects(rpc('mkdir', { side: 'project', path: project, name: '../escaped' }), /name cannot be used/);
});

test('links inside a copied folder: files are copied, folders and dead links are skipped', { skip }, async (t) => {
  const { transfer, project, remote } = await connected(t);
  write(path.join(remote, 'tree', 'real.txt'), 'x');
  fs.symlinkSync('real.txt', path.join(remote, 'tree', 'to-file'));
  fs.symlinkSync('.', path.join(remote, 'tree', 'circle'));
  fs.symlinkSync('nowhere', path.join(remote, 'tree', 'dead'));
  const result = await transfer({ direction: 'toProject', sources: [path.join(remote, 'tree')], destination: project });
  assert.deepEqual([result.state, result.filesDone, result.skipped], ['done', 2, 2]);
  assert.deepEqual(fs.readdirSync(path.join(project, 'tree')).sort(), ['real.txt', 'to-file']);
});

test('a cancelled transfer leaves the old file and no temporary one', { skip }, async (t) => {
  const { rpc, project, remote } = await connected(t);
  fs.writeFileSync(path.join(project, 'huge'), Buffer.alloc(300 * 1024 * 1024, 1));
  write(path.join(remote, 'huge'), 'old');
  const { transfer } = await rpc('transfer/start', { direction: 'toServer', sources: [path.join(project, 'huge')], destination: remote, conflict: 'replace' });
  await waitFor(async () => (await rpc('transfers'))[0].bytesDone > 0, 'the first bytes');
  await rpc('transfer/cancel', { id: transfer.id });
  await waitFor(async () => (await rpc('transfers'))[0].state === 'cancelled', 'the cancel');
  assert.equal(String(read(remote, 'huge')), 'old');
  assert.deepEqual(leftovers(remote), []);
});

test('rename and delete: never over a file, never through a link, never the home folder', { skip }, async (t) => {
  const { rpc, ended, remote, folder } = await connected(t);
  write(path.join(remote, 'a'), 'a');
  write(path.join(remote, 'b'), 'b');
  await assert.rejects(rpc('rename', { path: path.join(remote, 'a'), name: 'b' }), /already there/);
  await rpc('rename', { path: path.join(remote, 'a'), name: 'c' });
  assert.equal(String(read(remote, 'c')), 'a');

  write(path.join(folder, 'kept', 'file'), 'kept');
  write(path.join(remote, 'gone', 'deep', 'file'), 'x');
  fs.symlinkSync(path.join(folder, 'kept'), path.join(remote, 'gone', 'link'));
  const removed = await ended(await rpc('remove', { paths: [path.join(remote, 'gone')] }));
  assert.deepEqual([removed.state, removed.filesDone], ['done', 4]);
  assert.equal(fs.existsSync(path.join(remote, 'gone')), false);
  assert.equal(String(read(folder, 'kept', 'file')), 'kept');
  for (const target of ['/', os.userInfo().homedir, `${os.userInfo().homedir}/x/..`]) {
    await assert.rejects(rpc('remove', { paths: [target] }), /home folder/);
  }
});

test('a file downloads to the device through a ticket', { skip }, async (t) => {
  const { rpc, port, remote } = await connected(t);
  const content = crypto.randomBytes(3 * 1024 * 1024);
  write(path.join(remote, 'photo "é".jpg'), content);
  const { ticket } = await rpc('download/ticket', { path: path.join(remote, 'photo "é".jpg') });
  const response = await fetch(`http://127.0.0.1:${port}/download/${ticket}`);
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename*=UTF-8\'\'photo%20%22%C3%A9%22.jpg');
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(content));
  assert.equal((await fetch(`http://127.0.0.1:${port}/download/made-up`)).status, 410);
  await assert.rejects(rpc('download/ticket', { path: remote }), /Only files/);

  const gone = await rpc('download/ticket', { path: path.join(remote, 'photo "é".jpg') });
  fs.rmSync(path.join(remote, 'photo "é".jpg'));
  assert.equal((await fetch(`http://127.0.0.1:${port}/download/${gone.ticket}`)).status, 404, 'an error is not saved as the file');
});

test('an upload from the device: asked about a taken name, complete or not at all', { skip }, async (t) => {
  const { port, remote, connectionId } = await connected(t);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.after(() => socket.terminate());
  const messages: PlaceUploadServerMessage[] = [];
  socket.on('message', (data) => messages.push(JSON.parse(String(data))));
  const next = async (...types: string[]) => {
    const found = await waitFor(() => messages.find(({ type }) => types.includes(type)), types.join(' or '));
    messages.splice(0, messages.indexOf(found) + 1);
    return found;
  };
  const nextError = async () => {
    const found = await next('error');
    return found.type === 'error' ? found.message : '';
  };
  const start = (name: string, size: number, conflict?: string) => socket.send(JSON.stringify({ type: 'start', connectionId, directory: remote, name, size, conflict }));
  await next('hello');

  const content = crypto.randomBytes(700 * 1024);
  start('photo.jpg', content.length);
  await next('ready');
  for (let at = 0; at < content.length; at += 256 * 1024) socket.send(content.subarray(at, at + 256 * 1024));
  socket.send(JSON.stringify({ type: 'end' }));
  await next('done');
  assert.ok(read(remote, 'photo.jpg').equals(content));

  start('photo.jpg', 3);
  await next('exists');
  start('photo.jpg', 3, 'replace');
  await next('ready');
  socket.send(Buffer.from('ab'));
  socket.send(JSON.stringify({ type: 'end' }));
  assert.match((await nextError()), /incomplete/);
  assert.ok(read(remote, 'photo.jpg').equals(content), 'the old one is untouched');

  start('../escaped', 1);
  assert.match((await nextError()), /name cannot be used/);

  start('cut-off', 10);
  await next('ready');
  socket.send(Buffer.from('ab'));
  socket.close();
  await waitFor(() => leftovers(remote).length === 0, 'the clean-up');
  assert.equal(fs.existsSync(path.join(remote, 'cut-off')), false);
});

test('a lost connection is reported as such, and a transfer over it ends', { skip }, async (t) => {
  const { rpc, project, remote, sessions } = await connected(t);
  fs.writeFileSync(path.join(project, 'huge'), Buffer.alloc(300 * 1024 * 1024, 1));
  await rpc('transfer/start', { direction: 'toServer', sources: [path.join(project, 'huge')], destination: remote });
  await waitFor(async () => (await rpc('transfers'))[0].bytesDone > 0, 'the first bytes');
  for (const pid of sessions()) process.kill(pid, 'SIGKILL');
  await waitFor(() => rpc('list', { path: remote }).then(() => false, ({ code }) => code === 'DISCONNECTED'), 'the loss');
});

/** The plugin on its own: this machine needs no server and no sign-in. */
async function onHost(t: TestContext) {
  const home = temporaryFolder(t);
  const project = path.join(home, 'project');
  fs.mkdirSync(project);
  const plugin = await startProcess(t, home);
  const opened = await plugin.rpc('connect/host', { path: project });
  return { ...plugin, home, project, opened, rpc: ((route, input = {}) => plugin.rpc(route, { connectionId: opened.connectionId, ...input })) as Rpc };
}

test('this machine opens without signing in, in the project or else at home, and stays open', async (t) => {
  const { rpc, home, project, opened } = await onHost(t);
  assert.deepEqual([opened.name, opened.home, opened.path], [os.hostname(), home, project]);
  assert.equal((await rpc('connect/host', { path: '/not/there' })).path, home);
  await rpc('disconnect');
  write(path.join(project, '.env'), 'A=1');
  assert.deepEqual((await rpc('list', { path: project })).entries.map(({ name }: PlaceEntry) => name), ['.env']);
  assert.ok((await rpc('list', { path: '/' })).entries.length > 0, 'not only the project');
  await assert.rejects(rpc('remove', { paths: [home] }), /home folder/);
});

test('an upload lands on this machine, and can be renamed, downloaded and deleted there', async (t) => {
  const { rpc, port, project, opened } = await onHost(t);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.after(() => socket.terminate());
  const seen: string[] = [];
  socket.on('message', (data) => seen.push(JSON.parse(String(data)).type));
  await waitFor(() => seen.includes('hello'));
  const content = crypto.randomBytes(2 * 1024 * 1024);
  socket.send(JSON.stringify({ type: 'start', connectionId: opened.connectionId, directory: project, name: 'photo.jpg', size: content.length }));
  await waitFor(() => seen.includes('ready'));
  for (let at = 0; at < content.length; at += 256 * 1024) socket.send(content.subarray(at, at + 256 * 1024));
  socket.send(JSON.stringify({ type: 'end' }));
  await waitFor(() => seen.includes('done'), 'the upload');
  assert.ok(read(project, 'photo.jpg').equals(content));

  await rpc('rename', { path: path.join(project, 'photo.jpg'), name: 'cat.jpg' });
  const { ticket } = await rpc('download/ticket', { path: path.join(project, 'cat.jpg') });
  assert.ok(Buffer.from(await (await fetch(`http://127.0.0.1:${port}/download/${ticket}`)).arrayBuffer()).equals(content));
  await rpc('remove', { paths: [path.join(project, 'cat.jpg')] });
  await waitFor(() => fs.readdirSync(project).length === 0, 'the delete');
});

test('a file is read, saved with its mode kept, and not saved over a change made meanwhile', async (t) => {
  const { rpc, project } = await onHost(t);
  const file = path.join(project, 'run.sh');
  write(file, '\ufeffecho é\r\n', 0o750);
  const opened = await rpc('read', { path: file });
  assert.equal(opened.text, '\ufeffecho é\r\n', 'byte-order mark and line ends are left alone');

  const saved = await rpc('write', { path: file, text: 'echo 2\n', hash: opened.hash });
  assert.equal(String(read(file)), 'echo 2\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o750);

  fs.writeFileSync(file, 'an agent was here');
  await assert.rejects(rpc('write', { path: file, text: 'mine', hash: saved.hash }), { code: 'CHANGED' });
  assert.equal(String(read(file)), 'an agent was here');
  fs.rmSync(file);
  await assert.rejects(rpc('write', { path: file, text: 'mine', hash: saved.hash }), { code: 'CHANGED' });
  await rpc('write', { path: file, text: 'mine', hash: null });
  assert.equal(String(read(file)), 'mine');
});

test('what is not text, or too large, is not opened; a new file never replaces one', async (t) => {
  const { rpc, project } = await onHost(t);
  write(path.join(project, 'image'), Buffer.from([0x89, 0x50, 0, 1]));
  write(path.join(project, 'latin1'), Buffer.from([0x63, 0xe9]));
  write(path.join(project, 'big'), Buffer.alloc(2 * 1024 * 1024 + 1, 97));
  await assert.rejects(rpc('read', { path: path.join(project, 'image') }), /not a text file/);
  await assert.rejects(rpc('read', { path: path.join(project, 'latin1') }), /not a text file/);
  await assert.rejects(rpc('read', { path: path.join(project, 'big') }), /too large/);
  assert.equal((await rpc('create', { path: project, name: '.env' })).path, path.join(project, '.env'));
  await assert.rejects(rpc('create', { path: project, name: '.env' }), { code: 'EXISTS' });
  await assert.rejects(rpc('create', { path: project, name: '../x' }), /name cannot be used/);
});

test('a file on a server is edited the same way', { skip }, async (t) => {
  const { rpc, remote } = await connected(t);
  write(path.join(remote, 'site.conf'), 'old', 0o640);
  const { text, hash } = await rpc('read', { path: path.join(remote, 'site.conf') });
  assert.equal(text, 'old');
  await rpc('write', { path: path.join(remote, 'site.conf'), text: 'new', hash });
  assert.deepEqual([String(read(remote, 'site.conf')), fs.statSync(path.join(remote, 'site.conf')).mode & 0o777], ['new', 0o640]);
});

test('requests from a web page, and for connections that are not known, are refused', { skip }, async (t) => {
  const { port, remote, rpc } = await connected(t);
  const body = JSON.stringify({});
  assert.equal((await fetch(`http://127.0.0.1:${port}/servers`, { method: 'POST', body, headers: { origin: 'https://example.com' } })).status, 403);
  await assert.rejects(rpc('list', { connectionId: 'guess', path: remote }), { code: 'DISCONNECTED' });
  await assert.rejects(rpc('__proto__'), /Not found/);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: 'https://example.com' });
  await assert.rejects(new Promise((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); }), /401/);
});

test('a file that turns up after the question is asked is not replaced', { skip }, async (t) => {
  const { transfer, rpc, ended, project, remote } = await connected(t);
  fs.mkdirSync(path.join(remote, 'tree'));
  fs.writeFileSync(path.join(remote, 'tree', 'a-huge'), Buffer.alloc(200 * 1024 * 1024));
  for (let i = 0; i < 8; i += 1) fs.writeFileSync(path.join(remote, 'tree', `b-${i}`), Buffer.alloc(30 * 1024 * 1024));
  write(path.join(remote, 'tree', 'z-notes.md'), 'from the server');
  const { transfer: started } = await rpc('transfer/start', { direction: 'toProject', sources: [path.join(remote, 'tree')], destination: project });
  await waitFor(() => fs.existsSync(path.join(project, 'tree')), 'the folder');
  for (const name of ['b-7', 'z-notes.md']) fs.writeFileSync(path.join(project, 'tree', name), 'written meanwhile');
  const result = await ended(started);
  assert.deepEqual([result.state, result.skipped], ['done', 2]);
  assert.equal(String(read(project, 'tree', 'z-notes.md')), 'written meanwhile');
  assert.equal(String(read(project, 'tree', 'b-7')), 'written meanwhile');
  assert.equal(result.bytesDone, result.bytesTotal);
  assert.equal((await transfer({ direction: 'toProject', sources: [path.join(remote, 'tree')], destination: project, conflict: 'skip' })).filesDone, 0);
});

test('names with a backslash are whole names', { skip }, async (t) => {
  const { transfer, project, remote } = await connected(t);
  write(path.join(remote, '2024\\a.txt'), '1');
  write(path.join(remote, '2025\\a.txt'), '2');
  await transfer({ direction: 'toProject', sources: ['2024\\a.txt', '2025\\a.txt'].map((name) => path.join(remote, name)), destination: project });
  assert.deepEqual(fs.readdirSync(project).sort(), ['2024\\a.txt', '2025\\a.txt']);
});

test('a folder copied into itself, on a server that is this machine, has an end', { skip }, async (t) => {
  const { transfer, project } = await connected(t);
  write(path.join(project, 'src', 'deep', 'file'), 'x');
  const result = await transfer({ direction: 'toServer', sources: [path.join(project, 'src')], destination: path.join(project, 'src', 'deep') });
  assert.deepEqual([result.state, result.filesDone], ['done', 1]);
  assert.deepEqual(fs.readdirSync(path.join(project, 'src', 'deep', 'src', 'deep')), ['file']);
});

test('many small files take no 40 ms pauses, and a wide deep tree does not open them all at once', { skip }, async (t) => {
  const { transfer, rpc, ended, project, remote } = await connected(t);
  const fill = (folder: string, depth: number) => {
    for (let i = 0; i < 4; i += 1) {
      write(path.join(folder, `d${i}`, 'file'), 'x');
      if (depth > 1) fill(path.join(folder, `d${i}`), depth - 1);
    }
  };
  fill(path.join(project, 'tree'), 4);
  const before = Date.now();
  const result = await transfer({ direction: 'toServer', sources: [path.join(project, 'tree')], destination: remote });
  assert.deepEqual([result.state, result.filesDone], ['done', 340]);
  assert.equal((await ended(await rpc('remove', { paths: [path.join(remote, 'tree')] }))).filesDone, 681);
  assert.ok(Date.now() - before < 6000, `took ${Date.now() - before} ms`);
});

test('a delete can be cancelled', { skip }, async (t) => {
  const { rpc, ended, remote } = await connected(t);
  for (let i = 0; i < 3000; i += 1) write(path.join(remote, 'many', `f${i}`), '');
  const job = await rpc('remove', { paths: [path.join(remote, 'many')] });
  await rpc('transfer/cancel', { id: job.id });
  assert.equal((await ended(job)).state, 'cancelled');
  assert.ok(fs.readdirSync(path.join(remote, 'many')).length > 0);
});

test('cancel works on a server that has stopped answering, and the next copy gets its turn', { skip }, async (t) => {
  const { rpc, project, remote, sessions } = await connected(t);
  fs.writeFileSync(path.join(project, 'huge'), Buffer.alloc(300 * 1024 * 1024, 1));
  const { transfer } = await rpc('transfer/start', { direction: 'toServer', sources: [path.join(project, 'huge')], destination: remote });
  await waitFor(async () => (await rpc('transfers'))[0].bytesDone > 0, 'the first bytes');
  const pids = sessions();
  for (const pid of pids) process.kill(pid, 'SIGSTOP');
  await rpc('transfer/cancel', { id: transfer.id });
  await waitFor(async () => (await rpc('transfers'))[0].state === 'cancelled', 'the cancel');
  for (const pid of pids) process.kill(pid, 'SIGCONT');
  await waitFor(() => leftovers(remote).length === 0, 'the clean-up');
});

test('disconnecting, or stopping the plugin, clears up what was half copied', { skip }, async (t) => {
  const stops: Array<[string, (context: Awaited<ReturnType<typeof connected>>) => unknown]> = [
    ['toServer', ({ rpc }) => rpc('disconnect')], ['toProject', ({ child }) => child.kill('SIGTERM')],
  ];
  for (const [direction, stop] of stops) {
    const context = await connected(t);
    const { rpc, project, remote } = context;
    const [from, to] = direction === 'toServer' ? [project, remote] : [remote, project];
    fs.writeFileSync(path.join(from, 'huge'), Buffer.alloc(300 * 1024 * 1024, 1));
    await rpc('transfer/start', { direction, sources: [path.join(from, 'huge')], destination: to });
    await waitFor(() => leftovers(to).length === 1, 'the temporary file');
    await stop(context);
    await waitFor(() => leftovers(to).length === 0, 'the clean-up');
    assert.equal(fs.existsSync(path.join(to, 'huge')), false);
  }
});

test('the connection survives the server renewing its keys right after the first sign-in', { skip }, async (t) => {
  const { transfer, project, remote } = await connected(t, ['RekeyLimit 1M']);
  fs.writeFileSync(path.join(project, 'big'), Buffer.alloc(20 * 1024 * 1024, 1));
  assert.equal((await transfer({ direction: 'toServer', sources: [path.join(project, 'big')], destination: remote })).state, 'done');
});

const isRoot = process.getuid?.() === 0;

test('a replaced file keeps its owner', { skip: skip || (!isRoot && 'needs root') }, async (t) => {
  const { transfer, project, remote } = await connected(t);
  write(path.join(project, 'page'), 'new');
  write(path.join(remote, 'page'), 'old', 0o640);
  fs.chownSync(path.join(remote, 'page'), 33, 34);
  await transfer({ direction: 'toServer', sources: [path.join(project, 'page')], destination: remote, conflict: 'replace' });
  const { uid, gid, mode } = fs.statSync(path.join(remote, 'page'));
  assert.deepEqual([String(read(remote, 'page')), uid, gid, mode & 0o777], ['new', 33, 34, 0o640]);
});

test('another account on this machine is refused', { skip: (!isRoot || process.platform !== 'linux') && 'needs root on Linux' }, async (t) => {
  const folder = temporaryFolder(t);
  const { port, rpc } = await startProcess(t, folder);
  assert.ok(await rpc('servers'));
  const script = `fetch('http://127.0.0.1:${port}/servers', { method: 'POST', body: '{}' }).then((r) => console.log(r.status))`;
  const { stdout, stderr } = spawnSync(process.execPath, ['-e', script], { uid: 65534, gid: 65534, cwd: '/', env: { PATH: process.env.PATH, HOME: '/' } });
  assert.equal(String(stdout).trim(), '403', String(stderr));
});

test('a file that belongs to someone else is only touched once the new contents are complete', async (t) => {
  const [{ LocalFiles }, { writeFile }] = await Promise.all([import('@/modules/file-places/process/files.js'), import('@/modules/file-places/process/copy.js')]);
  const folder = temporaryFolder(t);
  const files = await LocalFiles.at(folder);
  const target = path.join(folder, 'page');
  fs.writeFileSync(target, 'old and longer');
  const { ino } = fs.statSync(target);
  const open = files.open.bind(files);
  // As if the old file had another owner that cannot be given to the new one.
  files.open = async (...args) => {
    const file = await open(...args);
    const info = file.info.bind(file);
    return Object.assign(file, { info: async () => ({ ...await info(), uid: -1 }), chown: async () => { throw new Error('no'); } });
  };
  await assert.rejects(writeFile(files, target, { mode: 0o644, replace: true }, async (file) => {
    await file.write(Buffer.from('ne'), 0);
    throw new Error('cut off');
  }), /cut off/);
  assert.equal(String(fs.readFileSync(target)), 'old and longer');
  await writeFile(files, target, { mode: 0o644, replace: true }, (file) => file.write(Buffer.from('new'), 0));
  assert.deepEqual([String(fs.readFileSync(target)), fs.statSync(target).ino, fs.readdirSync(folder)], ['new', ino, ['page']]);
});

test('a server without posix-rename: a replacement that fails puts the old file back', async () => {
  const { RemoteFiles } = await import('@/modules/file-places/process/files.js');
  const contents = new Map([['/a', 'old'], ['/b.part', 'new']]);
  let isBroken = true;
  const missing = Object.assign(new Error('No such file'), { code: 2 });
  const stats = { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, size: 1, mode: 0o644, uid: 0, gid: 0, mtime: 0 } as unknown as Stats;
  type Done = (error?: Error, stats?: Stats) => void;
  const files = new RemoteFiles({
    ext_openssh_rename: () => { throw new Error('Server does not support this extended request'); },
    lstat: (target: string, done: Done) => (contents.has(target) ? done(undefined, stats) : done(missing)),
    unlink: (target: string, done: Done) => { contents.delete(target); done(); },
    rename: (from: string, to: string, done: Done) => {
      if (isBroken && from === '/b.part') { done(new Error('Failure')); return; }
      contents.set(to, contents.get(from)!);
      contents.delete(from);
      done();
    },
  } as unknown as SFTPWrapper);
  await assert.rejects(files.replace('/b.part', '/a'));
  assert.deepEqual([...contents], [['/b.part', 'new'], ['/a', 'old']]);
  isBroken = false;
  await files.replace('/b.part', '/a');
  assert.deepEqual([...contents], [['/a', 'new']]);
});

test('files that are not text say so, and can be fetched from either side', async (t) => {
  const home = temporaryFolder(t);
  const project = path.join(home, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'a.bin'), Buffer.from([1, 0, 2]), { mode: 0o640 });
  fs.chmodSync(path.join(project, 'a.bin'), 0o640);
  fs.writeFileSync(path.join(project, 'big.txt'), 'x'.repeat(2 * 1024 * 1024 + 1));
  fs.writeFileSync(path.join(home, 'outside.txt'), 'no');
  const { rpc: call, port } = await startProcess(t, home);
  const { connectionId } = await call('connect/host');
  const rpc = (route: string, input: Record<string, unknown>) => call(route, { connectionId, side: 'project', root: project, ...input });
  const { entries } = await rpc('list', { path: project });
  assert.equal(entries.find(({ name }: PlaceEntry) => name === 'a.bin').mode & 0o777, 0o640);
  const codeOf = (promise: Promise<unknown>) => promise.then(() => null, (error: { code: string }) => error.code);
  assert.equal(await codeOf(rpc('read', { path: path.join(project, 'a.bin') })), 'BINARY');
  assert.equal(await codeOf(rpc('read', { path: path.join(project, 'big.txt') })), 'TOO_LARGE');
  const { ticket, name, size } = await rpc('download/ticket', { path: path.join(project, 'a.bin') });
  assert.deepEqual([name, size], ['a.bin', 3]);
  const response = await fetch(`http://127.0.0.1:${port}/download/${ticket}`);
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 0, 2]);
  await assert.rejects(rpc('download/ticket', { path: path.join(home, 'outside.txt') }), /outside the project/);
});
