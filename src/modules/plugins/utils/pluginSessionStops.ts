import { api, readApiErrorMessage } from '@/shared/api';
import type { PluginRunningSession, PluginSessionStopOptions, PluginSessionStopResult } from '@/shared/types';

type StopFailureStatus = Extract<PluginSessionStopResult, { ok: false }>['status'];

const SERVER_STOP_STATUSES: ReadonlySet<string> = new Set(['not_running', 'not_found', 'forbidden', 'failed']);

/**
 * Turns the stop route's response into the plugin-facing result. The route answers `stopped` with a success body and
 * every other outcome with an error body whose `details.status` names it; anything else (an older server, a proxy
 * page) is an `error`.
 */
async function readStopResponse(response: Response, requestedSessionId: string): Promise<PluginSessionStopResult> {
  const body = await response.json().catch(() => null) as {
    data?: { status?: unknown; sessionId?: unknown };
    error?: { details?: { status?: unknown; sessionId?: unknown } };
  } | null;

  if (response.ok && body?.data?.status === 'stopped') {
    const sessionId = typeof body.data.sessionId === 'string' ? body.data.sessionId : requestedSessionId;
    return { ok: true, status: 'stopped', sessionId };
  }

  const details = body?.error?.details;
  const status: StopFailureStatus = typeof details?.status === 'string' && SERVER_STOP_STATUSES.has(details.status)
    ? details.status as StopFailureStatus
    : 'error';
  return {
    ok: false,
    status,
    sessionId: typeof details?.sessionId === 'string' ? details.sessionId : null,
    error: readApiErrorMessage(body) ?? `Request failed (${response.status})`,
  };
}

/** Plugins pass whatever they hold; the host never throws back at them for a malformed argument. */
const invalidArgument = (error: string): PluginSessionStopResult => ({ ok: false, status: 'error', sessionId: null, error });

const readProvider = (options: PluginSessionStopOptions | undefined) =>
  typeof options?.provider === 'string' && options.provider ? options.provider : undefined;

/**
 * What plugin UIs get as `stopSession(sessionId, options?)`: stops the session's running turn exactly as the chat's
 * Stop button does (the server runs the same abort as `chat.abort`), so the chat records a normal stop, not an error,
 * and every open chat sees the same frames. `sessionId` is CloudCLI's session id or the agent's own session/thread id;
 * `options.provider` pins the latter to one agent. Background work that outlives the turn is left alone, as the Stop
 * button leaves it; stop it per task with `stopPluginBackgroundTask`. Resolves, never rejects; nothing is retried.
 * Used by the plugins module's tab host (PluginTabContent) and tool-row host (PluginToolRenderer).
 */
export async function stopPluginSession(
  sessionId: string,
  options?: PluginSessionStopOptions,
): Promise<PluginSessionStopResult> {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return invalidArgument('sessionId is required');
  try {
    return await readStopResponse(await api.stopSession(sessionId.trim(), readProvider(options)), sessionId.trim());
  } catch (error) {
    // A transport failure (offline, connection reset) is still a result, never a rejection.
    return { ok: false, status: 'error', sessionId: null, error: error instanceof Error ? error.message : 'Request failed' };
  }
}

/**
 * What plugin UIs get as `stopBackgroundTask(sessionId, taskId, options?)`: stops one background task (an agent, a
 * workflow or a backgrounded command still running after its turn) exactly as the chat's background-tasks ✕ does
 * (`chat.stop-task`); the provider reports the stop in the chat. Same ids, options and results as `stopPluginSession`.
 * Used by PluginTabContent and PluginToolRenderer, like `stopPluginSession`.
 */
export async function stopPluginBackgroundTask(
  sessionId: string,
  taskId: string,
  options?: PluginSessionStopOptions,
): Promise<PluginSessionStopResult> {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return invalidArgument('sessionId is required');
  if (typeof taskId !== 'string' || !taskId.trim()) return invalidArgument('taskId is required');
  try {
    const response = await api.stopSessionTask(sessionId.trim(), taskId.trim(), readProvider(options));
    return await readStopResponse(response, sessionId.trim());
  } catch (error) {
    return { ok: false, status: 'error', sessionId: null, error: error instanceof Error ? error.message : 'Request failed' };
  }
}

/** One entry of the running-sessions route as a plugin sees it, or null for a malformed one. */
function readRunningSession(value: unknown): PluginRunningSession | null {
  const entry = value as Record<string, unknown> | null;
  if (!entry || typeof entry.sessionId !== 'string' || typeof entry.provider !== 'string') return null;
  const processIds = Array.isArray(entry.processIds)
    ? entry.processIds.filter((pid): pid is number => Number.isInteger(pid) && (pid as number) > 0)
    : [];
  return {
    sessionId: entry.sessionId,
    provider: entry.provider,
    providerSessionId: typeof entry.providerSessionId === 'string' ? entry.providerSessionId : null,
    processIds,
    startedAt: typeof entry.startedAt === 'number' ? entry.startedAt : null,
    background: entry.background === true,
    canStop: entry.canInterrupt !== false,
  };
}

/**
 * What plugin UIs get as `listRunningSessions()`: the sessions working right now, each with the agent processes
 * CloudCLI started for it, so a plugin that lists processes (the Agents tab) can tell which session a pid belongs to
 * and stop it with `stopSession` rather than by signal. Resolves to an empty list when the host cannot answer; never
 * rejects. Used by the plugins module's tab host (PluginTabContent).
 */
export async function listPluginRunningSessions(): Promise<PluginRunningSession[]> {
  try {
    const response = await api.runningSessions();
    if (!response.ok) return [];
    const body = await response.json().catch(() => null) as { data?: { sessions?: unknown } } | null;
    const sessions = Array.isArray(body?.data?.sessions) ? body.data.sessions : [];
    return sessions.map(readRunningSession).filter((entry): entry is PluginRunningSession => entry !== null);
  } catch {
    return [];
  }
}
