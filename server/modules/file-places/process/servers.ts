/** The servers the user saved, and those already in ~/.ssh/config. */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { SftpConfigServer, SftpServer } from '@/shared/types.js';

import { UserError, isMissing } from './errors.js';

/** Where the SFTP plugin this came from kept them, so servers saved there are still here. */
export const DATA_DIRECTORY = path.join(os.homedir(), '.claude-code-ui', 'plugin-data', 'sftp');
const SERVERS_FILE = path.join(DATA_DIRECTORY, 'servers.json');
const CONFIG_ID = 'ssh-config:';

export const expandHome = (target: string): string => (
  target === '~' || target.startsWith('~/') ? path.join(os.homedir(), target.slice(1)) : target
);

async function readSaved(): Promise<SftpServer[]> {
  let text: string;
  try {
    text = await fs.readFile(SERVERS_FILE, 'utf8');
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const rows: unknown = JSON.parse(text);
  return Array.isArray(rows) ? rows.map((row) => clean(row)) : [];
}

/** Replaces the file in one step, readable by this user only. */
async function writeSaved(servers: SftpServer[]): Promise<void> {
  await fs.mkdir(DATA_DIRECTORY, { recursive: true, mode: 0o700 });
  const temporary = `${SERVERS_FILE}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(servers, null, 2), { mode: 0o600 });
  await fs.rename(temporary, SERVERS_FILE);
}

/** Takes only the known fields, so nothing else a request carries is ever stored. */
function clean(input: unknown): SftpServer {
  const row = (input ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof row[key] === 'string' ? (row[key] as string).trim() : '');
  const host = text('host');
  const port = row.port === undefined || row.port === '' ? 22 : Number(row.port);
  if (!host || /[\s\0/]/.test(host)) throw new UserError('Enter the server\'s address');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError('The port is a number from 1 to 65535');
  const user = text('user');
  if (!user) throw new UserError('Enter the user name to sign in with');
  return {
    id: text('id') || crypto.randomUUID(),
    name: text('name') || host,
    host, port, user,
    identityFile: text('identityFile'),
    startPath: text('startPath'),
  };
}

export async function saveServer(input: unknown): Promise<SftpServer> {
  const server = clean(input);
  const servers = await readSaved();
  const index = servers.findIndex(({ id }) => id === server.id);
  if (index === -1) servers.push({ ...server, id: crypto.randomUUID() });
  else servers[index] = server;
  await writeSaved(servers);
  return index === -1 ? servers[servers.length - 1] : server;
}

export async function deleteServer(id: unknown): Promise<void> {
  await writeSaved((await readSaved()).filter((server) => server.id !== id));
}

/**
 * Reads the hosts of an OpenSSH client config: those named outright, with the
 * first value found for each option, as ssh does. `Include` and `Match` are
 * not followed. Exported for the tests.
 */
export function parseSshConfig(text: string, defaultUser: string): SftpConfigServer[] {
  const blocks: { patterns: string[]; options: Map<string, string> }[] = [{ patterns: ['*'], options: new Map() }];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+?)\s*$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].replace(/^"(.*)"$/, '$1');
    if (key === 'host') blocks.push({ patterns: match[2].split(/\s+/).map((part) => part.replace(/^"(.*)"$/, '$1')), options: new Map() });
    else if (key === 'match') blocks.push({ patterns: [], options: new Map() });
    else {
      const { options } = blocks[blocks.length - 1];
      if (!options.has(key)) options.set(key, value);
    }
  }
  const matches = (pattern: string, alias: string) => new RegExp(
    `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`,
  ).test(alias);
  const aliases = [...new Set(blocks.flatMap(({ patterns }) => patterns).filter((pattern) => !/[*?!]/.test(pattern)))];
  return aliases.map((alias) => {
    const option = (key: string): string => blocks.find(({ patterns, options }) => (
      options.has(key)
      && patterns.some((pattern) => !pattern.startsWith('!') && matches(pattern, alias))
      && !patterns.some((pattern) => pattern.startsWith('!') && matches(pattern.slice(1), alias))
    ))?.options.get(key) ?? '';
    const host = option('hostname').replace(/%h/g, alias) || alias;
    const user = option('user') || defaultUser;
    const jump = option('proxyjump') || option('proxycommand');
    return {
      id: CONFIG_ID + alias,
      name: alias,
      host,
      port: Number(option('port')) || 22,
      user,
      identityFile: option('identityfile').replace(/%d/g, os.homedir()).replace(/%h/g, host).replace(/%r/g, user).replace(/%%/g, '%'),
      startPath: '',
      unsupported: jump && jump !== 'none' ? 'It goes through another server (ProxyJump), which cannot be done here yet' : '',
    };
  });
}

async function readConfigServers(): Promise<SftpConfigServer[]> {
  try {
    const text = await fs.readFile(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
    return parseSshConfig(text, os.userInfo().username);
  } catch {
    // None, or not readable: there is nothing to offer.
    return [];
  }
}

export async function listServers(): Promise<{ saved: SftpServer[]; config: SftpConfigServer[]; user: string }> {
  const [saved, config] = await Promise.all([readSaved(), readConfigServers()]);
  return { saved, config, user: os.userInfo().username };
}

export async function findServer(id: unknown): Promise<SftpServer> {
  const { saved, config } = await listServers();
  const server = [...saved, ...config].find((candidate) => candidate.id === id);
  if (!server) throw new UserError('That server is not saved any more');
  if ('unsupported' in server && server.unsupported) throw new UserError(String(server.unsupported));
  return server;
}
