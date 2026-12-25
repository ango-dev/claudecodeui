/** What the views of this module ask of CloudCLI: calls to the file-places process, uploads and downloads. */

import { api, readApiErrorMessage } from '@/shared/api';
import { getStoredAuthToken } from '@/shared/authToken';
import type { PlaceRpcResult } from '@/shared/types';

/** What the Files tab hands these views; made by FilePlaces. */
export type PlacesHost = {
  /** The open project's folder. */
  readonly projectPath: string;
  onProjectChange(callback: () => void): () => void;
  /** Back to the project's own tree. */
  openProject(): void;
};

export class RpcError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

export type Rpc = <T = unknown>(path: string, input?: Record<string, unknown>) => Promise<T>;

export const rpc: Rpc = async <T>(route: string, input: Record<string, unknown> = {}): Promise<T> => {
  let result: PlaceRpcResult<T>;
  try {
    result = await (await api.filePlaces.rpc(route, input)).json() as PlaceRpcResult<T>;
  } catch {
    // CloudCLI's own failure: it was restarted, or this page is offline.
    throw new RpcError('CloudCLI could not be reached', 'UNREACHABLE');
  }
  if (result?.ok === true) return result.data;
  if (result?.ok === false) throw new RpcError(result.message, result.code);
  // CloudCLI answered itself: the process could not be started.
  throw new RpcError(readApiErrorMessage(result) ?? 'The files of this place could not be reached', 'UNREACHABLE');
};

export const uploadSocketUrl = (): string => {
  const token = getStoredAuthToken();
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/plugin-ws/cloudcli-files${token ? `?token=${encodeURIComponent(token)}` : ''}`;
};

/** Handed to the browser in pieces this large, which it can keep out of the page's memory. */
const PIECE_BYTES = 16 * 1024 * 1024;

export class TooLargeError extends Error {}

/**
 * Fetches a file's contents. It is fetched here rather than opened as a link,
 * which would need CloudCLI's login token in its address and so in the
 * browser's history. `limit` refuses larger files before a byte is read.
 */
export async function fetchFile(
  ask: Rpc, target: Record<string, unknown>,
  { signal, type = 'application/octet-stream', limit = Infinity, onProgress = () => {} }: {
    signal: AbortSignal; type?: string; limit?: number; onProgress?: (received: number) => void;
  },
): Promise<{ blob: Blob; name: string }> {
  const { ticket, name, size: expected } = await ask<{ ticket: string; name: string; size: number }>('download/ticket', target);
  if (expected > limit) throw new TooLargeError('It is too large to show here');
  const response = await api.filePlaces.download(ticket, { signal });
  if (!response.ok || !response.body) {
    const failure = await response.json().catch(() => null) as { message?: string } | null;
    throw new Error(failure?.message ?? 'The download failed');
  }
  const pieces: Blob[] = [];
  let chunks: BlobPart[] = [];
  let waiting = 0;
  let received = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (value) {
      chunks.push(value as BlobPart);
      waiting += value.length;
      received += value.length;
      onProgress(received);
    }
    if (waiting >= PIECE_BYTES || (done && waiting > 0)) {
      pieces.push(new Blob(chunks, { type }));
      chunks = [];
      waiting = 0;
    }
    if (done) break;
  }
  const size = Number(response.headers.get('content-length'));
  if (size && received !== size) throw new Error('The download was cut off');
  return { blob: new Blob(pieces, { type }), name };
}

/** Hands contents to the browser to save as a file. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
