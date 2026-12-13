import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import type { PermissionMode, Project } from '@/shared/types';

/**
 * "Queue separately" in the send menu queues a message as a turn of its own:
 * with "Combine queued messages" on, the server still never merges it with
 * the messages queued around it. Enter keeps the default (it joins the queued
 * message), and taking a separate message back into the composer to edit it
 * does not quietly turn it into an ordinary one.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };

const requests: Array<{ url: string; method: string; body: unknown }> = [];

// Each test gets its own session: the drafts store is module-wide.
let sessionCounter = 0;

const renderBusyComposer = () => {
  sessionCounter += 1;
  const session = { id: `session-separate-${sessionCounter}` };
  return renderHook(() =>
    useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: session,
      currentSessionId: session.id,
      provider: 'claude',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading: true,
      processingSessions: new Map(),
      canAbortSession: true,
      tokenBudget: null,
      sendMessage: () => undefined,
      scrollToBottom: () => undefined,
      addMessage: () => undefined,
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }),
  );
};

type ComposerView = ReturnType<typeof renderBusyComposer>;

const type = async (view: ComposerView, text: string) => {
  await act(async () => { view.result.current.setInput(text); });
};

/** Enter, or the queue button: queues while the reply runs. */
const pressEnter = async (view: ComposerView) => {
  await act(async () => { await view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });
};

const choose = async (view: ComposerView, choice: 'queue' | 'queueSeparately') => {
  await act(async () => { await view.result.current.handleSendMenuChoice(choice); });
};

/** What each queue POST asked the server to store, in order. */
const queuedBodies = () => requests
  .filter((request) => request.url.includes('/api/user/drafts/queue') && request.method === 'POST')
  .map((request) => (request.body as { message: Record<string, unknown> }).message);

beforeEach(() => {
  requests.length = 0;
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

test('Queue separately queues the message with the flag; Enter and Queue keep queueing as before', async () => {
  const view = renderBusyComposer();
  await type(view, 'first');
  await pressEnter(view);
  await type(view, 'on its own');
  await choose(view, 'queueSeparately');
  await type(view, 'after it');
  await choose(view, 'queue');

  assert.deepEqual(
    view.result.current.queuedDrafts.map((draft) => [draft.content, draft.separate === true]),
    [['first', false], ['on its own', true], ['after it', false]],
  );
  await waitFor(() => assert.equal(queuedBodies().length, 3));
  const [first, separate, after] = queuedBodies();
  assert.equal('separate' in (first ?? {}), false, 'an ordinary message keeps its shape');
  assert.equal(separate?.separate, true);
  assert.equal(separate?.content, 'on its own');
  assert.equal('separate' in (after ?? {}), false);
  assert.equal(view.result.current.input, '', 'the composer is cleared, as after Queue');
});

test('edit all on a separate message and Enter queue it separately again', async () => {
  const view = renderBusyComposer();
  await type(view, 'alone');
  await choose(view, 'queueSeparately');
  assert.equal(view.result.current.requeuesSeparately, false, 'nothing pulled back yet');

  await act(async () => { view.result.current.editAllQueuedDrafts(); });
  assert.equal(view.result.current.input, 'alone');
  assert.equal(view.result.current.queuedDrafts.length, 0);
  assert.equal(view.result.current.requeuesSeparately, true);

  await type(view, 'alone, edited');
  await pressEnter(view);

  await waitFor(() => assert.equal(queuedBodies().length, 2));
  assert.equal(queuedBodies()[1]?.content, 'alone, edited');
  assert.equal(queuedBodies()[1]?.separate, true, 'the round trip keeps it separate');
  assert.equal(view.result.current.queuedDrafts[0]?.separate, true);
  assert.equal(view.result.current.requeuesSeparately, false, 'forgotten once it left the composer');
});

test('editing a separate message on its own keeps it separate; the menu\'s Queue can still merge it', async () => {
  const view = renderBusyComposer();
  await type(view, 'combined');
  await pressEnter(view);
  await type(view, 'alone');
  await choose(view, 'queueSeparately');
  const separateId = view.result.current.queuedDrafts[1]?.id ?? '';

  await act(async () => { view.result.current.editQueuedDraft(separateId); });
  assert.equal(view.result.current.input, 'alone');
  assert.equal(view.result.current.requeuesSeparately, true);
  assert.deepEqual(view.result.current.queuedDrafts.map((draft) => draft.content), ['combined']);

  // An explicit Queue says to merge it after all.
  await choose(view, 'queue');
  await waitFor(() => assert.equal(queuedBodies().length, 3));
  assert.equal('separate' in (queuedBodies()[2] ?? {}), false);
});

test('pulling back a mix of merged and separate messages gives one ordinary message', async () => {
  const view = renderBusyComposer();
  await type(view, 'merged');
  await pressEnter(view);
  await type(view, 'separate');
  await choose(view, 'queueSeparately');

  await act(async () => { view.result.current.editAllQueuedDrafts(); });
  // One composer, one message: the queue's boundary cannot survive the edit.
  assert.equal(view.result.current.input, 'merged\n\nseparate');
  assert.equal(view.result.current.requeuesSeparately, false);

  await pressEnter(view);
  await waitFor(() => assert.equal(queuedBodies().length, 3));
  assert.equal('separate' in (queuedBodies()[2] ?? {}), false);
});

test('a separate message pulled back is forgotten once the composer is cleared', async () => {
  const view = renderBusyComposer();
  await type(view, 'alone');
  await choose(view, 'queueSeparately');
  await act(async () => { view.result.current.editAllQueuedDrafts(); });
  assert.equal(view.result.current.requeuesSeparately, true);

  await type(view, '');
  assert.equal(view.result.current.requeuesSeparately, false);

  // What is typed next is a new message, queued the default way.
  await type(view, 'something new');
  await pressEnter(view);
  await waitFor(() => assert.equal(queuedBodies().length, 2));
  assert.equal('separate' in (queuedBodies()[1] ?? {}), false);
});
