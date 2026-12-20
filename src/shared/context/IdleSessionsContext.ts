import { createContext, useContext } from 'react';

/** The empty set, shared so readers outside a provider keep one identity. */
const NO_IDLE_SESSIONS: ReadonlySet<string> = new Set();

/**
 * Sessions whose process the server keeps open, idle, with Codex subagents'
 * results the main agent has not read yet (the running-sessions poll's
 * `idleSessions`). Provided by the shared SessionProtectionProvider beside the
 * busy-session contexts; kept in a file of its own, without JSX.
 */
export const IdleSessionIdsContext = createContext<ReadonlySet<string>>(NO_IDLE_SESSIONS);

/**
 * Used by the chat module (ChatInterface, for its composer): the sessions
 * whose process is kept open, idle, with Codex subagents' results the main
 * agent has not read. Never busy sessions — they look finished — but a send
 * there asks the server first whether it would start a new process and lose
 * those results. Empty outside a SessionProtectionProvider.
 */
export function useIdleSessionIdSet(): ReadonlySet<string> {
  return useContext(IdleSessionIdsContext);
}
