/**
 * Who is calling. This process's port is open to every account on this machine,
 * and what it does, it does as the user CloudCLI runs as. Linux says which
 * account a local connection belongs to; others than that user (and root, who
 * can do anything anyway) are refused. Elsewhere there is nothing to ask.
 */

import fs from 'node:fs/promises';
import type { Socket } from 'node:net';

const hexPort = (port: number): string => port.toString(16).toUpperCase().padStart(4, '0');
/** 127.0.0.1 as /proc writes it: each byte in hex, last one first. */
const hexAddress = (address: string): string => (
  address.split('.').reverse().map((part) => Number(part).toString(16).toUpperCase().padStart(2, '0')).join('')
);

/** The account on the other end, from the text of /proc/net/tcp and tcp6; null when it is not listed. Exported for the tests. */
export function findPeerUser(tables: string, address: string, port: number, ownPort: number): number | null {
  const mine = `${hexAddress('127.0.0.1')}:${hexPort(ownPort)}`;
  const theirs = `${hexAddress(address)}:${hexPort(port)}`;
  for (const line of tables.split('\n')) {
    const [, local, remote, , , , , uid] = line.trim().split(/\s+/);
    // A tcp6 row has the same address with the IPv4-mapped prefix in front.
    const isPeer = (entry: string | undefined, wanted: string) => entry === wanted || entry === `0000000000000000FFFF0000${wanted}`;
    if (isPeer(local, theirs) && isPeer(remote, mine)) return Number(uid);
  }
  return null;
}

export async function isOwnUser(socket: Socket): Promise<boolean> {
  if (process.platform !== 'linux' || !process.getuid) return true;
  const { remoteAddress, remotePort, localPort } = socket;
  let tables: string;
  try {
    tables = (await Promise.all(['tcp', 'tcp6'].map((name) => (
      fs.readFile(`/proc/net/${name}`, 'utf8').catch((error) => {
        if (name === 'tcp') throw error;
        return '';
      })
    )))).join('\n');
  } catch {
    // A system that hides it: no worse off than one without it.
    return true;
  }
  if (!remoteAddress || !remotePort || !localPort) return false;
  const uid = findPeerUser(tables, remoteAddress, remotePort, localPort);
  return uid === process.getuid() || uid === 0;
}
