import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { FetchBackedXhr } from '@/modules/chat/tests/uploadXhrFakes';
import { readDraftText, resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project, SessionActivityMap } from '@/shared/types';

/**
 * A message steered into a running turn is settled whichever session is open
 * when its fate is known.
 *
 * Switching sessions dropped the pending steer cards, so a later refusal
 * (STEER_UNAVAILABLE: the turn had already ended) found no card and the
 * message was neither queued nor restored — it was lost. And a run stopped
 * before the agent read an accepted message gave it back only if that
 * session was open at the time. The cards are now kept per session (hidden
 * while another is open), a refusal queues the message for its own session,
 * and so does the run's end; found idle without having seen that end, the
 * saved conversation decides whether it goes back in that session's composer.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const S1 = 'session-1';
const S2 = 'session-2';

let queued: Map<string, { content: string }>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

const fakeServer = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const path = String(url);
  const method = init?.method ?? 'GET';
  const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
  if (path.includes('/api/assets/files')) {
    const form = init?.body instanceof FormData ? init.body : new FormData();
    const files = form.getAll('files') as File[];
    return json({ attachments: files.map((file) => ({ name: file.name, path: `/uploads/${file.name}` })) });
  }
  if (path.endsWith('/api/user/drafts/queue') && method === 'POST') {
    queued.set(String(body.scope), body.message as { content: string });
    return json({ success: true });
  }
  if (path.endsWith('/api/user/drafts') && method === 'GET') {
    return json({ success: true, drafts: [] });
  }
  return json([]);
};

const running = (...sessionIds: string[]): SessionActivityMap => new Map(sessionIds.map((id) => [
  id, { statusText: null, canInterrupt: true, startedAt: 1, background: false, tasks: [] },
])) as SessionActivityMap;

type Props = { sessionId: string; processingSessions: SessionActivityMap };

const render = () => {
  const sent: Array<Record<string, unknown>> = [];
  const view = renderHook(
    ({ sessionId, processingSessions }: Props) => useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: { id: sessionId },
      currentSessionId: sessionId,
      provider: 'claude',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'model-1',
      currentProviderEffort: 'medium',
      // As ChatInterface derives it: the open session's own activity.
      isLoading: Boolean(processingSessions.get(sessionId) && !processingSessions.get(sessionId)?.background),
      processingSessions,
      canAbortSession: true,
      tokenBudget: null,
      sendMessage: (message) => { sent.push(message as Record<string, unknown>); },
      supportsSteering: true,
      scrollToBottom: () => undefined,
      addMessage: () => undefined,
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }),
    { initialProps: { sessionId: S1, processingSessions: running(S1) } },
  );
  return { view, sent };
};

type View = ReturnType<typeof render>['view'];

const steer = async (view: View, sent: Array<Record<string, unknown>>, text: string, files: File[] = []) => {
  await act(async () => {
    view.result.current.setInput(text);
    view.result.current.setAttachedFiles(files);
  });
  await act(async () => { await view.result.current.handleSendMenuChoice('steer'); });
  const frames = sent.filter((frame) => frame.type === 'chat.steer');
  return String(frames[frames.length - 1]?.messageId);
};

beforeEach(async () => {
  // Attachments upload through XMLHttpRequest; it goes to the fetch handler below.
  vi.stubGlobal('XMLHttpRequest', FetchBackedXhr);
  queued = new Map();
  resetChatDrafts();
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(fakeServer));
  await i18n.changeLanguage('en');
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetChatDrafts();
  localStorage.clear();
});

test('a steer card is hidden while another session is open, and shown again on return', async () => {
  const { view, sent } = render();
  const messageId = await steer(view, sent, 'use the other file');
  act(() => view.result.current.handleSteerOutcome(S1, messageId, 'accepted'));

  view.rerender({ sessionId: S2, processingSessions: running(S1) });
  assert.equal(view.result.current.pendingSteers.length, 0, 'not shown in another session');

  view.rerender({ sessionId: S1, processingSessions: running(S1) });
  assert.deepEqual(view.result.current.pendingSteers.map((card) => card.content), ['use the other file']);
});

test('a steer refused after the user switched sessions is queued for its own session', async () => {
  const { view, sent } = render();
  const messageId = await steer(view, sent, 'one more thing');

  view.rerender({ sessionId: S2, processingSessions: running(S1) });
  await act(async () => { view.result.current.handleSteerOutcome(S1, messageId, 'refused'); });

  await vi.waitFor(() => assert.equal(queued.get(S1)?.content, 'one more thing'));
  assert.equal(queued.has(S2), false);
  view.rerender({ sessionId: S1, processingSessions: new Map() });
  assert.deepEqual(view.result.current.pendingSteers, [], 'the card is settled');
});

test('an accepted steer whose run was found over while another session is open goes back into its own composer', async () => {
  const { view, sent } = render();
  const notes = new File(['x'], 'notes.txt', { type: 'text/plain' });
  const messageId = await steer(view, sent, 'stop after this file', [notes]);
  act(() => view.result.current.handleSteerOutcome(S1, messageId, 'accepted'));

  view.rerender({ sessionId: S2, processingSessions: running(S1) });
  await act(async () => { view.result.current.setInput('typed in session two'); });
  // Session one is idle at the next poll, without its `complete` seen here.
  view.rerender({ sessionId: S2, processingSessions: new Map() });
  await vi.waitFor(() => assert.equal(readDraftText(S1), 'stop after this file', 'kept as session one\'s draft'));

  assert.equal(view.result.current.input, 'typed in session two', 'the open composer is not touched');
  assert.deepEqual(view.result.current.attachedFiles, []);
  assert.equal(queued.size, 0, 'not sent twice on a guess');

  view.rerender({ sessionId: S1, processingSessions: new Map() });
  assert.equal(view.result.current.input, 'stop after this file');
  assert.deepEqual(view.result.current.attachedFiles, [notes], 'its files come back with it');
  assert.deepEqual(view.result.current.pendingSteers, []);
});
