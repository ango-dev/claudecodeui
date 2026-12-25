/** An error whose message is meant for the user. */
export class UserError extends Error {
  constructor(message: string, readonly code = 'ERROR') {
    super(message);
  }
}

/** A name is taken, and nobody said to replace what has it. */
export const alreadyThere = (): UserError => new UserError('Something with that name is already there', 'EXISTS');

const NODE_MESSAGES: Record<string, string> = {
  ENOENT: 'No such file or folder',
  EACCES: 'Permission denied',
  EPERM: 'Not permitted',
  EEXIST: 'It already exists',
  ENOTDIR: 'Not a folder',
  EISDIR: 'It is a folder',
  ENOTEMPTY: 'The folder is not empty',
  ENOSPC: 'No space left on the disk',
  EROFS: 'The disk is read-only',
  ENOTFOUND: 'The host name could not be found',
  EAI_AGAIN: 'The host name could not be looked up',
  ECONNREFUSED: 'The server refused the connection',
  ECONNRESET: 'The server closed the connection',
  EHOSTUNREACH: 'The server cannot be reached',
  ENETUNREACH: 'The network cannot be reached',
  ETIMEDOUT: 'The server did not answer',
};

/** SFTP status codes (draft-ietf-secsh-filexfer-02). */
const SFTP_MESSAGES: Record<number, string> = {
  2: 'No such file or folder',
  3: 'Permission denied',
  6: 'Not connected any more',
  7: 'Not connected any more',
  8: 'The server does not support this',
};

export const errorCode = (error: unknown): string | number | undefined =>
  (error as { code?: string | number } | null)?.code;

export const isMissing = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 2;
};

export const isDenied = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === 'EACCES' || code === 'EPERM' || code === 3;
};

/** A sentence for the user. SFTP's catch-all "Failure" says nothing, so `fallback` replaces it. */
export function describeError(error: unknown, fallback = 'The server could not do that'): string {
  if (error instanceof UserError) return error.message;
  const code = errorCode(error);
  if (typeof code === 'string' && NODE_MESSAGES[code]) return NODE_MESSAGES[code];
  if (typeof code === 'number' && SFTP_MESSAGES[code]) return SFTP_MESSAGES[code];
  if (code === 4) return fallback;
  const message = error instanceof Error ? error.message : String(error);
  return message || fallback;
}
