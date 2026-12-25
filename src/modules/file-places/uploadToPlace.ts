/** Sends files of the user's device to the server, one after another over one socket. */

import type { PlaceConflictChoice, PlaceUploadClientMessage, PlaceUploadServerMessage } from '@/shared/types';
import { uploadSocketUrl } from '@/modules/file-places/placesClient';

const FRAME_BYTES = 256 * 1024;
/** Sent and not yet written to the server. Bounds memory along the way, and makes progress true. */
const WINDOW_BYTES = 4 * 1024 * 1024;

export type UploadRequest = {
  connectionId: string;
  directory: string;
  files: File[];
  signal: AbortSignal;
  onProgress: (file: File, sent: number) => void;
  onFileDone: (file: File, outcome: 'done' | 'skipped' | { message: string }) => void;
  /** For names that are taken; one taken since the user was asked is skipped. */
  conflict: PlaceConflictChoice;
};

export async function uploadFiles(request: UploadRequest): Promise<void> {
  const socket = new WebSocket(uploadSocketUrl());
  socket.binaryType = 'arraybuffer';
  const messages: PlaceUploadServerMessage[] = [];
  let isClosed = false;
  let acknowledged = 0;
  let wake = () => {};
  const changed = () => new Promise<void>((resolve) => { wake = resolve; });
  let onAck = () => {};
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as PlaceUploadServerMessage;
    if (message.type === 'ack') {
      acknowledged = message.received;
      onAck();
    } else messages.push(message);
    wake();
  };
  socket.onclose = () => {
    isClosed = true;
    wake();
  };
  const stop = () => {
    if (socket.readyState === WebSocket.OPEN) say({ type: 'cancel' });
    socket.close();
  };
  request.signal.addEventListener('abort', stop);
  const say = (message: PlaceUploadClientMessage) => socket.send(JSON.stringify(message));
  const check = () => {
    if (request.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    if (isClosed && messages.length === 0) throw new Error('The connection to CloudCLI was lost');
  };
  const next = async (): Promise<PlaceUploadServerMessage> => {
    while (messages.length === 0) {
      check();
      await changed();
    }
    return messages.shift()!;
  };

  const sendOne = async (file: File): Promise<'done' | 'skipped'> => {
    acknowledged = 0;
    onAck = () => request.onProgress(file, acknowledged);
    say({
      type: 'start', connectionId: request.connectionId, directory: request.directory, name: file.name, size: file.size,
      conflict: request.conflict,
    });
    const first = await next();
    if (first.type === 'exists') return 'skipped';
    if (first.type === 'error') throw new Error(first.message);
    for (let position = 0; position < file.size;) {
      check();
      if (messages.length > 0) break; // Already refused.
      if (position - acknowledged >= WINDOW_BYTES) {
        await changed();
        continue;
      }
      const part = await file.slice(position, position + FRAME_BYTES).arrayBuffer().catch(() => null);
      if (!part) {
        // End this one on the server too, or its answer is taken for the next file's.
        check();
        say({ type: 'cancel' });
        await next();
        throw new Error('This device could not read the file');
      }
      check();
      socket.send(part);
      position += part.byteLength;
    }
    if (messages.length === 0) say({ type: 'end' });
    const last = await next();
    if (last.type === 'exists') return 'skipped';
    if (last.type === 'error') throw new Error(last.message);
    return 'done';
  };

  try {
    // `hello`, once the socket reaches the file-places process.
    await next();
    for (const file of request.files) {
      try {
        request.onFileDone(file, await sendOne(file));
      } catch (error) {
        check();
        request.onFileDone(file, { message: error instanceof Error ? error.message : String(error) });
      }
    }
  } finally {
    request.signal.removeEventListener('abort', stop);
    socket.close();
  }
}
