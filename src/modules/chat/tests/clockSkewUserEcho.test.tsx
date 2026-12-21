import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { matchOptimisticUserEchoes } from '@/modules/chat/utils/sessionMessageReconciliation';
import { resetServerClock } from '@/shared/serverClock';
import type { ChatMessage, NormalizedMessage, Project, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * Issue #1195: a message the user sent showed twice, the second copy below the
 * agent's reply, whenever the browser's clock ran more than ten seconds ahead
 * of the server's. The bubble shown at once is stamped by the browser, its
 * saved copy by the server, and the two are only recognised as one message
 * inside a time window. These drive the real socket handler, the real session
 * hook and the real matching with a browser clock one minute ahead.
 */

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
      // The session has no saved rows yet: the store's first fetch finds nothing.
      sessionMessages: () => Promise.resolve({ ok: false, status: 404, json: async () => ({}) }),
    },
  },
}));

const SESSION = 'session-1';
const SERVER_NOW = Date.parse('2026-09-19T12:00:00.000Z');
const BROWSER_AHEAD_MS = 60_000;

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};

// Held outside the render so the hooks see the same objects on every render,
// as they do from ChatInterface.
const session = { id: SESSION } as ProjectSession;
const sendMessage = vi.fn();
const resetStreamingState = vi.fn();
const setTokenBudget = () => {};
const setPendingPermissionRequests = () => {};
const requestLatestMessages = async () => {};
const NO_PERMISSION_REQUESTS: never[] = [];

/** The saved copy of the user's message, as the transcript on the server holds it. */
const savedCopy = (content: string): NormalizedMessage => ({
  id: 'saved-user-row',
  sessionId: SESSION,
  provider: 'claude',
  kind: 'text',
  role: 'user',
  content,
  // Written a moment after the send, by the server's clock.
  timestamp: new Date(SERVER_NOW + 400).toISOString(),
} as NormalizedMessage);

/**
 * Renders the socket handler and the session hook over one real store, the way
 * ChatInterface wires them.
 */
function renderChat() {
  let listener: ((message: ServerEvent) => void) | null = null;

  const view = renderHook(() => {
    const sessionStore = useSessionStore();
    const streamTimersRef = useRef(new Map<string, number>());
    const accumulatedStreamsRef = useRef(new Map<string, string>());
    const lastSeqRef = useRef(new Map<string, number>());
    const statusCheckSentAtRef = useRef(new Map<string, number>());

    useChatRealtimeHandlers({
      isActive: true,
      subscribe: (fn) => {
        listener = fn;
        return () => { listener = null; };
      },
      provider: 'claude',
      selectedSession: session,
      currentSessionId: SESSION,
      setTokenBudget,
      pendingPermissionRequests: NO_PERMISSION_REQUESTS,
      setPendingPermissionRequests,
      streamTimersRef,
      accumulatedStreamsRef,
      lastSeqRef,
      statusCheckSentAtRef,
      requestLatestMessages,
      sessionStore,
    });

    const sessionState = useChatSessionState({
      isActive: true,
      selectedProject: project,
      selectedSession: session,
      ws: null,
      sendMessage,
      resetStreamingState,
      statusCheckSentAtRef,
      lastSeqRef,
      sessionStore,
    });

    return { sessionStore, sessionState };
  });

  /** The server acknowledges the subscription, stamping the ack with its own clock. */
  const acknowledgeSubscription = () => {
    act(() => {
      listener?.({
        kind: 'chat_subscribed',
        sessionId: SESSION,
        isProcessing: false,
        lastSeq: 0,
        pendingPermissions: [],
        timestamp: new Date(SERVER_NOW).toISOString(),
      } as unknown as ServerEvent);
    });
  };

  /** The composer shows the message at once, stamped with the browser's clock. */
  const sendFromComposer = (content: string) => {
    act(() => {
      view.result.current.sessionState.addMessage({
        type: 'user',
        content,
        timestamp: new Date(),
      } as ChatMessage);
    });
  };

  /** The composer answers for itself (a command's output, an error); the server never hears of the row. */
  const showFromComposer = (content: string) => {
    act(() => {
      view.result.current.sessionState.addMessage({ type: 'assistant', content, timestamp: Date.now() } as ChatMessage);
    });
  };

  /** The run opens with the prompt it was sent, under the bubble's own id. */
  const announceTurnPrompt = (echo: NormalizedMessage) => {
    act(() => {
      listener?.({ ...echo, timestamp: new Date(SERVER_NOW).toISOString(), isTurnPrompt: true } as unknown as ServerEvent);
    });
  };

  /** The rows the browser itself created for the session, not yet replaced by saved ones. */
  const browserRows = () => view.result.current.sessionStore
    .getMessages(SESSION)
    .filter((message: NormalizedMessage) => message.id.startsWith('local_'));

  return { acknowledgeSubscription, sendFromComposer, showFromComposer, announceTurnPrompt, browserRows };
}

beforeEach(() => {
  vi.useFakeTimers();
  // The browser's clock runs a minute ahead of the server's.
  vi.setSystemTime(SERVER_NOW + BROWSER_AHEAD_MS);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
  resetServerClock();
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetServerClock();
});

describe('a browser clock ahead of the server', () => {
  it('stamps a sent message on the server timeline, so its saved copy replaces it', () => {
    const { acknowledgeSubscription, sendFromComposer, browserRows } = renderChat();

    acknowledgeSubscription();
    sendFromComposer('run the tests');

    const [optimistic] = browserRows();
    assert.ok(optimistic, 'the sent message must show at once');
    assert.equal(
      optimistic.timestamp,
      new Date(SERVER_NOW).toISOString(),
      'the bubble must carry the server time, not a time one minute in its future',
    );

    assert.equal(
      matchOptimisticUserEchoes([savedCopy('run the tests')], [optimistic]).get(optimistic)?.id,
      'saved-user-row',
      'the saved copy must retire the bubble instead of showing next to it',
    );
  });

  it('leaves the message to the run\'s turn prompt when the offset was never measured', () => {
    // No acknowledgement yet: the bubble is stamped with the browser clock, and
    // the saved copy looks a minute too old to be the same message.
    const { sendFromComposer, announceTurnPrompt, browserRows } = renderChat();

    sendFromComposer('run the tests');

    const [optimistic] = browserRows();
    assert.equal(optimistic.timestamp, new Date(SERVER_NOW + BROWSER_AHEAD_MS).toISOString());
    assert.equal(matchOptimisticUserEchoes([savedCopy('run the tests')], [optimistic]).size, 0);

    // The server repeats the prompt under the bubble's id as the run starts,
    // which puts the bubble on the server's time however wrong the stamp was.
    announceTurnPrompt(optimistic);

    const [adopted] = browserRows();
    assert.equal(adopted.timestamp, new Date(SERVER_NOW).toISOString());
    assert.equal(matchOptimisticUserEchoes([savedCopy('run the tests')], [adopted]).size, 1);
  });

  it('stamps rows no server frame repeats, such as a command\'s output, on the server timeline', () => {
    const { acknowledgeSubscription, showFromComposer, browserRows } = renderChat();

    acknowledgeSubscription();
    showFromComposer('Nothing to clear.');

    // A minute ahead, it would stay below the next turn once that is saved.
    assert.equal(browserRows()[0]?.timestamp, new Date(SERVER_NOW).toISOString());
  });

  it('stamps a streaming reply on the server timeline too, so it stays after the message it answers', () => {
    const { acknowledgeSubscription } = renderChat();
    acknowledgeSubscription();

    const view = renderHook(() => useSessionStore());
    act(() => {
      view.result.current.updateStreaming(SESSION, 'Running them now', 'claude');
    });

    const [streaming] = view.result.current.getMessages(SESSION);
    assert.equal(streaming.timestamp, new Date(SERVER_NOW).toISOString());
  });
});
