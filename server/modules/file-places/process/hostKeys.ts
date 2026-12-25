/**
 * Which server keys are trusted: those in ~/.ssh/known_hosts, read only, and
 * those accepted in the tab, kept in a file of the same format beside the
 * saved servers.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { DATA_DIRECTORY } from './servers.js';

const ACCEPTED_FILE = path.join(DATA_DIRECTORY, 'known_hosts');

export type KnownKey = { type: string; key: string; revoked: boolean };

const hostLabel = (host: string, port: number): string => (port === 22 ? host : `[${host}]:${port}`).toLowerCase();

/** Whether a known_hosts host field (a pattern list, or one hashed name) covers the host. */
function coversHost(field: string, label: string): boolean {
  if (field.startsWith('|1|')) {
    const [, , salt, hash] = field.split('|');
    const actual = crypto.createHmac('sha1', Buffer.from(salt ?? '', 'base64')).update(label).digest();
    const expected = Buffer.from(hash ?? '', 'base64');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }
  const matches = (pattern: string) => new RegExp(
    `^${pattern.toLowerCase().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`,
  ).test(label);
  const patterns = field.split(',');
  return patterns.some((pattern) => !pattern.startsWith('!') && matches(pattern))
    && !patterns.some((pattern) => pattern.startsWith('!') && matches(pattern.slice(1)));
}

/** The keys a known_hosts text has for a host. Exported for the tests. */
export function findKnownKeys(text: string, host: string, port: number): KnownKey[] {
  const label = hostLabel(host, port);
  const keys: KnownKey[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    const marker = parts[0]?.startsWith('@') ? parts.shift() : undefined;
    // A certificate authority signs keys; the line does not hold the server's own.
    if (marker === '@cert-authority' || parts.length < 3 || parts[0].startsWith('#')) continue;
    if (coversHost(parts[0], label)) keys.push({ type: parts[1], key: parts[2], revoked: marker === '@revoked' });
  }
  return keys;
}

export async function loadKnownKeys(host: string, port: number): Promise<KnownKey[]> {
  const files = [path.join(os.homedir(), '.ssh', 'known_hosts'), ACCEPTED_FILE];
  const texts = await Promise.all(files.map((file) => fs.readFile(file, 'utf8').catch(() => '')));
  return texts.flatMap((text) => findKnownKeys(text, host, port));
}

export async function acceptKey(host: string, port: number, type: string, key: Buffer): Promise<void> {
  await fs.mkdir(DATA_DIRECTORY, { recursive: true, mode: 0o700 });
  await fs.appendFile(ACCEPTED_FILE, `${hostLabel(host, port)} ${type} ${key.toString('base64')}\n`, { mode: 0o600 });
}

/** As `ssh-keygen -l` prints it. */
export const fingerprint = (key: Buffer): string => (
  `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
);

/** The type a key blob names itself with. */
export function keyType(key: Buffer): string {
  const length = key.length >= 4 ? key.readUInt32BE(0) : 0;
  return key.subarray(4, 4 + length).toString('latin1');
}

export type KeyVerdict = 'trusted' | 'new' | 'changed' | 'revoked';

export function judgeKey(known: KnownKey[], key: Buffer): KeyVerdict {
  const encoded = key.toString('base64');
  if (known.some((entry) => entry.revoked && entry.key === encoded)) return 'revoked';
  const usable = known.filter((entry) => !entry.revoked);
  if (usable.some((entry) => entry.key === encoded)) return 'trusted';
  // Another type of key for a host already known proves nothing either way,
  // but asking as if the host were new would hide that one is on file.
  return usable.length > 0 ? 'changed' : 'new';
}
