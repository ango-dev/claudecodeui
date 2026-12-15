import { randomUUID } from 'node:crypto';

import type { LLMProvider } from '@/shared/types.js';

/**
 * Getting a watchdog message to the agent of a session.
 *
 * - A session with a turn running gets it steered into that turn, the way the
 *   chat's "send while running" does: the agent reads it at its next tool
 *   call and can act on it at once (Claude, Codex and Antigravity runtimes
 *   take steering).
 * - Otherwise (no run, or the run cannot take it: its turn already ended, or
 *   the process is only held open for background work) it is put on the
 *   session's server-side queue, as if the user had queued it, and the
 *   queue's dispatcher is asked to send it. An idle session then starts a
 *   turn with it at once; a busy one takes it when its current turn ends.
 *
 * The queued turn runs with the options the composer would send for the
 * session: its recorded model, effort and permission mode, and the owner's
 * tool permission settings for its agent.
 */

/** How a message reached the session. */
type SessionDeliveryOutcome = 'steered' | 'queued' | 'failed';

/** The session fields delivery reads. */
type DeliverySession = {
  provider: string;
  model: string | null;
  effort: string | null;
  permission_mode: string | null;
};

/** The same cap the user module puts on a session's queue. */
const MAX_QUEUED_MESSAGES = 50;

/** What delivery needs from the rest of the app; the module wires the real ones, tests pass fakes. */
type SessionDeliveryDependencies = {
  getSession(sessionId: string): DeliverySession | null;
  /** The session's run when one is going, with the user who started it (null for a server-started run). */
  getRunningRun(sessionId: string): { provider: LLMProvider; userId: string | number | null } | null;
  steer(provider: LLMProvider, sessionId: string, text: string, options: Record<string, unknown>): Promise<boolean>;
  /** The CloudCLI user a server-originated message is queued and reported for (the single owner on a self-hosted install). */
  getOwnerUserId(): number | null;
  readUserPreferences(userId: number): Record<string, unknown>;
  appendQueuedMessage(userId: number, sessionId: string, message: Record<string, unknown>, maxLength: number): boolean;
  requestQueuedMessageDispatch(sessionId: string): void;
};

/** A chat writer's user id as a number, when it holds one. */
function readNumericUserId(value: string | number | null | undefined): number | null {
  const numeric = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof numeric === 'number' && Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

/**
 * The send options the composer would attach for this session, so a queued
 * watchdog message runs the way the user's own next message would.
 */
function buildQueuedSendOptions(session: DeliverySession, preferences: Record<string, unknown>): Record<string, unknown> {
  const toolsSettings = preferences[`${session.provider}Permissions`];
  const tools = toolsSettings && typeof toolsSettings === 'object' && !Array.isArray(toolsSettings)
    ? toolsSettings as Record<string, unknown>
    : null;
  return {
    ...(session.model ? { model: session.model } : {}),
    ...(session.effort ? { effort: session.effort } : {}),
    ...(session.permission_mode ? { permissionMode: session.permission_mode } : {}),
    ...(tools ? { toolsSettings: tools, skipPermissions: tools.skipPermissions === true } : {}),
  };
}

/**
 * Builds the function that sends a watchdog message to a session (see the
 * top of this file for the rules) and resolves how it went. Never throws:
 * a failure is logged and reported as `failed`.
 *
 * Used by memory-watchdog.module.ts with the real chat registry, runtime,
 * queue and database, and by the tests with fakes.
 */
export function createSessionMessageDelivery(dependencies: SessionDeliveryDependencies) {
  return async function deliverToSession(sessionId: string, text: string): Promise<SessionDeliveryOutcome> {
    try {
      const session = dependencies.getSession(sessionId);
      if (!session) {
        console.warn('[MemoryWatchdog] Not delivered: the session no longer exists', { sessionId });
        return 'failed';
      }

      const run = dependencies.getRunningRun(sessionId);
      if (run) {
        const steered = await dependencies.steer(run.provider, sessionId, text, {
          images: [],
          files: [],
          messageId: randomUUID(),
        });
        if (steered) {
          console.log('[MemoryWatchdog] Message steered into the running turn', { sessionId });
          return 'steered';
        }
      }

      const userId = readNumericUserId(run?.userId) ?? dependencies.getOwnerUserId();
      if (userId === null) {
        console.warn('[MemoryWatchdog] Not delivered: no CloudCLI user to queue the message for', { sessionId });
        return 'failed';
      }
      const queued = dependencies.appendQueuedMessage(userId, sessionId, {
        id: `memory-watchdog-${randomUUID()}`,
        content: text,
        options: buildQueuedSendOptions(session, dependencies.readUserPreferences(userId)),
        attachments: [],
        // A turn of its own, never merged into messages the user queued.
        separate: true,
      }, MAX_QUEUED_MESSAGES);
      if (!queued) {
        console.warn('[MemoryWatchdog] Not delivered: the session queue is full', { sessionId });
        return 'failed';
      }
      dependencies.requestQueuedMessageDispatch(sessionId);
      console.log('[MemoryWatchdog] Message queued for the session', { sessionId, busy: Boolean(run) });
      return 'queued';
    } catch (error) {
      console.error('[MemoryWatchdog] Could not deliver a message to the session', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return 'failed';
    }
  };
}
