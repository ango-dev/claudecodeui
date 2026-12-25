import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { FetchBackedXhr } from '@/modules/chat/tests/uploadXhrFakes';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession } from '@/shared/types';

/**
 * Steering: while a turn runs, Enter (and the send menu's Queue) sends the
 * message into that turn (`chat.steer`), which the agent reads at its next
 * step, instead of queueing it until the turn ends. The composer shows it as a
 * card until it is read, can take it back until then, and handles the ways it
 * can fail to land: the turn had already ended, or was stopped before the
 * agent read it (→ queued as the next turn).
 */

type StoredQueued = { id: string; content: string; options?: Record<string, unknown>; attachments: unknown[] };

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const SESSION: ProjectSession = { id: 'session-1' };
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let queued: Map<string, StoredQueued>;
/** The session's saved conversation, as the messages endpoint returns it. */
let savedMessages: Array<Record<string, unknown>>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

// The upload and queue endpoints, as the server implements them. `queued`
// keeps the latest message queued for each session.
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
    const message = body.message as StoredQueued;
    queued.set(String(body.scope), { ...message, attachments: message.attachments ?? [] });
    return json({ success: true });
  }
  if (path.endsWith('/api/user/drafts') && method === 'GET') {
    return json({ success: true, drafts: [] });
  }
  if (path.includes('/messages')) {
    return json({ success: true, data: { messages: savedMessages } });
  }
  return json([]);
};

type Props = { isLoading: boolean; supportsSteering: boolean };

const render = (initialProps: Partial<Props> = {}) => {
  const sent: Array<Record<string, unknown>> = [];
  const view = renderHook(
    ({ isLoading, supportsSteering }: Props) => useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: SESSION,
      currentSessionId: SESSION.id ?? null,
      provider: 'claude',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'model-1',
      currentProviderEffort: 'medium',
      isLoading,
      canAbortSession: true,
      tokenBudget: null,
      sendMessage: (message) => { sent.push(message as Record<string, unknown>); },
      supportsSteering,
      scrollToBottom: () => undefined,
      addMessage: () => undefined,
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }),
    { initialProps: { isLoading: true, supportsSteering: true, ...initialProps } },
  );
  return { view, sent };
};

type View = ReturnType<typeof render>['view'];

/** Types the message and chooses Queue from the send menu. */
const steer = async (view: View, text: string, files: File[] = []) => {
  await act(async () => {
    view.result.current.setInput(text);
    view.result.current.setAttachedFiles(files);
  });
  await act(async () => {
    await view.result.current.handleSendMenuChoice('steer');
  });
};

/** Types the message and presses Enter. */
const submit = async (view: View, text: string) => {
  await act(async () => {
    view.result.current.setInput(text);
  });
  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
};

const steerFrames = (sent: Array<Record<string, unknown>>) => sent.filter((frame) => frame.type === 'chat.steer');

beforeEach(async () => {
  // Attachments upload through XMLHttpRequest; it goes to the fetch handler below.
  vi.stubGlobal('XMLHttpRequest', FetchBackedXhr);
  queued = new Map();
  savedMessages = [];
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

test('Steer from the send menu sends the message into the running turn', async () => {
  const { view, sent } = render();

  await steer(view, 'use the other file', [new File(['x'], 'notes.txt', { type: 'text/plain' })]);

  const frames = steerFrames(sent);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].sessionId, 'session-1');
  assert.equal(frames[0].content, 'use the other file');
  assert.match(String(frames[0].messageId), UUID_PATTERN, 'the id becomes its transcript uuid');
  assert.deepEqual((frames[0].options as Record<string, unknown>).attachments, [{ name: 'notes.txt', path: '/uploads/notes.txt' }]);

  assert.equal(view.result.current.input, '', 'it leaves the composer like a sent message');
  assert.equal(view.result.current.attachedFiles.length, 0);
  assert.equal(queued.size, 0, 'nothing is queued');
  assert.deepEqual(view.result.current.queuedDrafts, []);
  assert.deepEqual(view.result.current.pendingSteers.map((steer) => [steer.content, steer.status]), [['use the other file', 'sending']]);
});

test('the card follows the message: accepted, then gone once the agent reads it', async () => {
  const { view, sent } = render();
  await steer(view, 'change course');
  const messageId = String(steerFrames(sent)[0].messageId);

  act(() => view.result.current.handleSteerOutcome('session-1', messageId, 'accepted'));
  assert.equal(view.result.current.pendingSteers[0]?.status, 'accepted');

  // Another user message (some other id) is not this one.
  act(() => view.result.current.handleSteerOutcome('session-1', 'some-other-id', 'delivered'));
  assert.equal(view.result.current.pendingSteers.length, 1);

  act(() => view.result.current.handleSteerOutcome('session-1', messageId, 'delivered'));
  assert.deepEqual(view.result.current.pendingSteers, []);
});

test('a message with images is recognised by the parts its echo is split into', async () => {
  const { view, sent } = render();
  await steer(view, 'look at this');
  const messageId = String(steerFrames(sent)[0].messageId);

  act(() => view.result.current.handleSteerOutcome('session-1', `${messageId}_text_0`, 'delivered'));
  assert.deepEqual(view.result.current.pendingSteers, []);
});

test('a steer refused because the turn had ended is queued as the next turn, leaving what was typed since', async () => {
  const { view, sent } = render();
  await steer(view, 'one more thing');
  const messageId = String(steerFrames(sent)[0].messageId);
  await act(async () => { view.result.current.setInput('half-typed'); });

  await act(async () => {
    view.result.current.handleSteerOutcome('session-1', messageId, 'refused');
  });
  await vi.waitFor(() => assert.equal(queued.get('session-1')?.content, 'one more thing'));

  assert.deepEqual(view.result.current.pendingSteers, []);
  assert.deepEqual(view.result.current.queuedDrafts.map((draft) => draft.content), ['one more thing']);
  assert.equal(view.result.current.input, 'half-typed', 'the composer is not touched');
});

test('a run that ends with an accepted message unread sends it as the next turn', async () => {
  const { view, sent } = render();
  await steer(view, 'do this instead');
  const messageId = String(steerFrames(sent)[0].messageId);
  act(() => view.result.current.handleSteerOutcome('session-1', messageId, 'accepted'));
  await act(async () => { view.result.current.setInput('typed since'); });

  // The user pressed Stop before the agent's next step.
  await act(async () => { view.result.current.handleRunEndedWithSteers('session-1'); });
  view.rerender({ isLoading: false, supportsSteering: true });

  await vi.waitFor(() => assert.equal(queued.get('session-1')?.content, 'do this instead'));
  assert.deepEqual(view.result.current.pendingSteers, []);
  assert.equal(view.result.current.input, 'typed since', 'the composer is not touched');
});

test('a session found idle after the page slept: what was read is done, the rest goes back to the composer', async () => {
  const { view, sent } = render();
  await steer(view, 'read meanwhile');
  await steer(view, 'same words, other agent');
  await steer(view, 'never read');
  const ids = steerFrames(sent).map((frame) => String(frame.messageId));
  act(() => { for (const id of ids) view.result.current.handleSteerOutcome('session-1', id, 'accepted'); });
  savedMessages = [
    { kind: 'text', role: 'user', id: ids[0], content: 'read meanwhile', timestamp: new Date().toISOString() },
    { kind: 'text', role: 'user', id: 'item_7', content: 'same words, other agent', timestamp: new Date().toISOString() },
    // An older message with the same words is not this one.
    { kind: 'text', role: 'user', id: 'item_1', content: 'never read', timestamp: '2020-01-01T00:00:00Z' },
  ];

  // Idle, with the run's end never seen here.
  view.rerender({ isLoading: false, supportsSteering: true });

  await vi.waitFor(() => assert.equal(view.result.current.input, 'never read'));
  assert.deepEqual(view.result.current.pendingSteers, []);
  assert.equal(queued.size, 0, 'not sent twice on a guess');
});

test('a message can be taken back until the agent reads it', async () => {
  const { view, sent } = render();
  await steer(view, 'first');
  await steer(view, 'second');
  await steer(view, 'third');
  const ids = steerFrames(sent).map((frame) => String(frame.messageId));
  act(() => { for (const id of ids) view.result.current.handleSteerOutcome('session-1', id, 'accepted'); });
  act(() => {
    view.result.current.takeBackSteer(ids[0], 'edit');
    view.result.current.takeBackSteer(ids[1], 'delete');
    view.result.current.takeBackSteer(ids[2], 'delete');
  });
  assert.deepEqual(
    sent.filter((frame) => frame.type === 'chat.steer-cancel').map((frame) => frame.messageId),
    ids,
  );
  assert.equal(view.result.current.pendingSteers.length, 3, 'the cards stay until the answer');

  act(() => {
    view.result.current.handleSteerOutcome('session-1', ids[0], 'canceled');
    view.result.current.handleSteerOutcome('session-1', ids[1], 'canceled');
    view.result.current.handleSteerOutcome('session-1', ids[2], 'cancelRefused');
  });
  assert.equal(view.result.current.input, 'first', 'the edited one is back in the message box');
  assert.deepEqual(view.result.current.pendingSteers.map((card) => card.content), ['third'], 'the agent has this one');
  assert.equal(queued.size, 0);
});

test('a message the agent read before the run ended is not restored', async () => {
  const { view, sent } = render();
  await steer(view, 'noted');
  const messageId = String(steerFrames(sent)[0].messageId);
  act(() => view.result.current.handleSteerOutcome('session-1', messageId, 'accepted'));
  act(() => view.result.current.handleSteerOutcome('session-1', messageId, 'delivered'));

  view.rerender({ isLoading: false, supportsSteering: true });

  assert.equal(view.result.current.input, '');
});

test('Enter during a turn hands the message to that turn', async () => {
  const { view, sent } = render();
  await submit(view, 'use this too');

  assert.equal(steerFrames(sent)[0]?.content, 'use this too');
  assert.equal(queued.size, 0);
});

test('After this turn, Queue separately and a slash command wait for the turn to end', async () => {
  const { view, sent } = render();
  for (const choice of ['queue', 'queueSeparately'] as const) {
    await act(async () => { view.result.current.setInput(choice); });
    await act(async () => { await view.result.current.handleSendMenuChoice(choice); });
    assert.equal(queued.get('session-1')?.content, choice);
  }
  await submit(view, '/compact');
  assert.equal(queued.get('session-1')?.content, '/compact');
  assert.equal(steerFrames(sent).length, 0);
});

test('a provider that cannot steer queues even when Steer is asked for', async () => {
  const { view, sent } = render({ supportsSteering: false });
  await steer(view, 'after this');

  assert.equal(steerFrames(sent).length, 0);
  assert.equal(queued.get('session-1')?.content, 'after this');
});

test('a slash command is a turn of its own, so Steer queues it', async () => {
  const { view, sent } = render();
  await steer(view, '/compact');

  assert.equal(steerFrames(sent).length, 0);
  assert.equal(queued.get('session-1')?.content, '/compact');
});

test('a refused steer joins the queue after the follow-ups already waiting', async () => {
  const { view, sent } = render();
  await submit(view, '/queued-first');
  await steer(view, 'steered');
  const messageId = String(steerFrames(sent)[0].messageId);

  await act(async () => {
    view.result.current.handleSteerOutcome('session-1', messageId, 'refused');
  });
  await vi.waitFor(() => assert.equal(queued.get('session-1')?.content, 'steered'));

  assert.deepEqual(view.result.current.queuedDrafts.map((draft) => draft.content), ['/queued-first', 'steered']);
});

test('pasted texts go into the turn with the steered message, as .txt files, and leave the composer', async () => {
  const { view, sent } = render();
  await act(async () => {
    view.result.current.setInput('see the log');
    view.result.current.setPastedTexts([{ id: 'paste-1', text: 'ERROR at line 4' }]);
  });
  await act(async () => {
    await view.result.current.handleSendMenuChoice('steer');
  });

  const [frame] = steerFrames(sent);
  assert.equal(frame?.content, 'see the log', 'the text is only what was typed');
  assert.deepEqual(
    (frame?.options as { attachments?: unknown[] } | undefined)?.attachments,
    [{ name: 'Pasted text.txt', path: '/uploads/Pasted text.txt' }],
    'the paste goes as its uploaded file',
  );
  assert.deepEqual(view.result.current.pastedTexts, []);
});

test('Steer chosen just as the turn ended sends the message as the next turn', async () => {
  const { view, sent } = render({ isLoading: false });
  await steer(view, 'hello');

  assert.equal(steerFrames(sent).length, 0);
  assert.equal(sent.filter((frame) => frame.type === 'chat.send').length, 1);
});
