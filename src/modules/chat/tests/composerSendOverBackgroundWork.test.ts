import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession, SessionActivityMap } from '@/shared/types';

/**
 * A session whose turn has ended with background work still running keeps
 * its composer usable, and a new message goes to the process that work runs
 * under, so the work carries on. When it cannot (the server says the held
 * process would not take a message with, say, a different reasoning effort),
 * sending would stop the work, so Enter queues the message instead, exactly as
 * during a running turn, and the server sends it once the work ends. The send
 * menu's Send anyway sends it now. An edit always restarts the session, so it
 * is never sent on Enter: only the edit banner's explicit "Save & stop" (the
 * menu's `send`) sends it. No dialog asks in any of these cases.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const SESSION: ProjectSession = { id: 'session-1' };

const backgroundOnly: SessionActivityMap = new Map([[
  'session-1',
  {
    statusText: null,
    canInterrupt: false,
    startedAt: 1,
    background: true,
    tasks: [
      { taskId: 'w1', toolUseId: 'toolu_wf', taskType: 'local_workflow', description: 'Audit the frontend', workflowName: 'frontend-architecture-audit', startedAt: 1 },
      { taskId: 'a1', toolUseId: 'toolu_agent', taskType: 'local_agent', description: 'Survey the repo', startedAt: 3 },
    ],
  },
]]);

type SendCheck = { stopsBackgroundWork: boolean; reason: string | null; losesUnreadResults?: boolean } | 'fail';

let sendCheck: SendCheck = { stopsBackgroundWork: false, reason: null };
const requests: Array<{ url: string; body: unknown }> = [];

type Frame = { type: string; anchorId?: string; content?: string; options?: Record<string, unknown> };

const renderComposer = (
  processingSessions: SessionActivityMap,
  { effort = 'medium', idleSessionIds }: { effort?: string; idleSessionIds?: ReadonlySet<string> } = {},
) => {
  const sent: Frame[] = [];
  const view = renderHook(({ currentEffort }: { currentEffort: string }) =>
    useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: SESSION,
      currentSessionId: SESSION.id,
      provider: 'claude',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: currentEffort,
      isLoading: false,
      processingSessions,
      idleSessionIds,
      canAbortSession: false,
      supportsSideQuestions: true,
      tokenBudget: null,
      sendMessage: (message) => { sent.push(message as Frame); },
      scrollToBottom: () => undefined,
      addMessage: () => undefined,
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }), { initialProps: { currentEffort: effort } });
  return {
    view,
    sends: () => sent.filter((message) => message.type === 'chat.send' || message.type === 'chat.edit-send'),
    frames: () => sent,
  };
};

type View = ReturnType<typeof renderComposer>['view'];

const checks = () => requests.filter((request) => request.url.includes('/send-check'));
const queueWrites = () => requests.filter((request) => request.url.includes('/api/user/drafts/queue'));

/** Waits for the composer's look-ahead send-check to settle. */
const settlePreview = async (view: View) => {
  await waitFor(() => assert.ok(checks().length > 0, 'the composer asks the server ahead of any send'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return view.result.current.backgroundSendStopReason;
};

const typeAndSubmit = async (view: View, text = 'hello') => {
  await act(async () => { view.result.current.setInput(text); });
  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
};

const plainEnter = () => ({
  key: 'Enter',
  altKey: false,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  preventDefault: () => undefined,
  nativeEvent: { isComposing: false },
} as unknown as Parameters<View['result']['current']['handleKeyDown']>[0]);

const beginEdit = async (view: View) => {
  await act(async () => {
    view.result.current.beginEditMessage({ type: 'user', content: 'earlier', transcriptAnchorId: 'u-anchor', timestamp: new Date() } as never);
  });
};

beforeEach(() => {
  sendCheck = { stopsBackgroundWork: false, reason: null };
  requests.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes('/send-check')) {
      if (sendCheck === 'fail') {
        return new Response('{}', { status: 500 });
      }
      return new Response(JSON.stringify({ success: true, data: sendCheck }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/api/user/drafts/queue')) {
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  resetChatDrafts();
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetChatDrafts();
  localStorage.clear();
});

test('a message the held process can take is sent at once: the work carries on', async () => {
  const { view, sends } = renderComposer(backgroundOnly);
  assert.equal(await settlePreview(view), null, 'the composer does not offer to queue');

  await typeAndSubmit(view);

  assert.equal(sends().length, 1);
  assert.equal(sends()[0]?.type, 'chat.send');
  assert.equal(queueWrites().length, 0, 'nothing is queued');
  const checked = checks().at(-1)?.body as { options: { effort?: string } } | undefined;
  assert.equal(checked?.options.effort, 'medium', 'the send asked with the options the message carries');
});

test('the look-ahead check tells the composer why Enter would queue, and follows the effort', async () => {
  sendCheck = { stopsBackgroundWork: true, reason: 'effort' };
  const { view } = renderComposer(backgroundOnly, { effort: 'high' });
  assert.equal(await settlePreview(view), 'effort');

  sendCheck = { stopsBackgroundWork: false, reason: null };
  const before = checks().length;
  await act(async () => { view.rerender({ currentEffort: 'medium' }); });
  await waitFor(() => assert.equal(checks().length, before + 1, 'a new effort is checked again'));
  await waitFor(() => assert.equal(view.result.current.backgroundSendStopReason, null));
});

test('Enter over work that sending would stop queues the message, with no dialog, and clears the composer', async () => {
  sendCheck = { stopsBackgroundWork: true, reason: 'unavailable' };
  const { view, sends } = renderComposer(backgroundOnly);
  await settlePreview(view);

  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => { view.result.current.handleKeyDown(plainEnter()); });
  await waitFor(() => assert.equal(queueWrites().length, 1));

  assert.equal(sends().length, 0, 'the work is not stopped');
  assert.equal((queueWrites()[0]?.body as { message: { content: string } } | undefined)?.message.content, 'hello');
  assert.deepEqual(view.result.current.queuedDrafts.map((draft) => draft.content), ['hello'], 'the queued card shows it');
  assert.equal(view.result.current.input, '');
  assert.ok(!('backgroundSendPrompt' in view.result.current), 'the composer has no dialog to open');
});

test('a different effort queues by default too, with that effort kept on the queued message', async () => {
  sendCheck = { stopsBackgroundWork: true, reason: 'effort' };
  const { view, sends } = renderComposer(backgroundOnly, { effort: 'high' });
  await settlePreview(view);

  await typeAndSubmit(view);

  assert.equal(sends().length, 0);
  const queued = queueWrites()[0]?.body as { message: { content: string; options: { effort?: string } } } | undefined;
  assert.equal(queued?.message.content, 'hello');
  assert.equal(queued?.message.options.effort, 'high', 'it starts at the new effort when the work ends');
});

test('a check that fails queues rather than stopping the work unasked', async () => {
  sendCheck = 'fail';
  const { view, sends } = renderComposer(backgroundOnly);
  assert.equal(await settlePreview(view), 'unavailable');

  await typeAndSubmit(view);

  assert.equal(sends().length, 0);
  assert.equal(queueWrites().length, 1);
});

test('Send anyway from the menu sends now, stopping the work, without asking the server again', async () => {
  sendCheck = { stopsBackgroundWork: true, reason: 'effort' };
  const { view, sends } = renderComposer(backgroundOnly);
  await settlePreview(view);
  const checksBefore = checks().length;

  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => { await view.result.current.handleSendMenuChoice('send'); });

  assert.equal(sends().length, 1);
  assert.equal(sends()[0]?.type, 'chat.send');
  assert.equal(sends()[0]?.content, 'hello');
  assert.equal(queueWrites().length, 0);
  assert.equal(checks().length, checksBefore, 'the choice was made in the menu');
});

test('Queue and Queue separately from the menu queue behind the work', async () => {
  sendCheck = { stopsBackgroundWork: true, reason: 'unavailable' };
  const { view, sends } = renderComposer(backgroundOnly);
  await settlePreview(view);

  await act(async () => { view.result.current.setInput('first'); });
  await act(async () => { await view.result.current.handleSendMenuChoice('queue'); });
  await act(async () => { view.result.current.setInput('second'); });
  await act(async () => { await view.result.current.handleSendMenuChoice('queueSeparately'); });

  assert.equal(sends().length, 0);
  const bodies = queueWrites().map((request) => (request.body as { message: { content: string; separate?: boolean } }).message);
  assert.deepEqual(bodies.map((message) => [message.content, message.separate ?? false]), [['first', false], ['second', true]]);
});

test('Side question from the menu asks on the side: nothing is sent or queued', async () => {
  sendCheck = { stopsBackgroundWork: true, reason: 'unavailable' };
  const { view, sends, frames } = renderComposer(backgroundOnly);
  await settlePreview(view);

  await act(async () => { view.result.current.setInput('what does this flag do?'); });
  await act(async () => { await view.result.current.handleSendMenuChoice('sideQuestion'); });

  assert.equal(sends().length, 0);
  assert.equal(queueWrites().length, 0);
  assert.deepEqual(frames().map((frame) => frame.type), ['chat.side_question']);
  assert.equal(view.result.current.input, '');
});

test('an edit over background work is never sent on Enter: the banner is asked for Save & stop', async () => {
  const { view, sends } = renderComposer(backgroundOnly);
  await beginEdit(view);
  assert.equal(view.result.current.backgroundSendStopReason, 'edit', 'an edit always restarts the session');
  assert.equal(view.result.current.editStopConfirmRequested, false);

  await act(async () => { view.result.current.setInput('changed'); });
  await act(async () => { view.result.current.handleKeyDown(plainEnter()); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

  assert.equal(sends().length, 0, 'the work is not stopped');
  assert.equal(queueWrites().length, 0, 'an edit cannot be queued');
  assert.equal(view.result.current.input, 'changed', 'the edit stays in the composer');
  assert.equal(view.result.current.editingAnchorId, 'u-anchor');
  assert.equal(view.result.current.editStopConfirmRequested, true, 'the banner says why Enter did nothing');
});

test('Save & stop (the menu\'s send) sends the edit', async () => {
  const { view, sends } = renderComposer(backgroundOnly);
  await beginEdit(view);
  await act(async () => { view.result.current.setInput('changed'); });

  await act(async () => { await view.result.current.handleSendMenuChoice('send'); });

  assert.equal(sends().length, 1);
  assert.equal(sends()[0]?.type, 'chat.edit-send');
  assert.equal(sends()[0]?.anchorId, 'u-anchor');
  assert.equal(view.result.current.editStopConfirmRequested, false, 'the request lapses with the edit');
});

test('a session with nothing in the background sends without a check, an edit included', async () => {
  const { view, sends } = renderComposer(new Map());
  assert.equal(view.result.current.backgroundSendStopReason, null);
  await beginEdit(view);
  assert.equal(view.result.current.backgroundSendStopReason, null);

  await typeAndSubmit(view);

  assert.equal(checks().length, 0);
  assert.equal(sends().length, 1);
  assert.equal(sends()[0]?.type, 'chat.edit-send');
});

// ─── A Codex process kept idle with its subagents' results unread ───────────
// The session is not busy (no activity entry), but the poll lists it idle: a
// message its process cannot take would start a new one and lose the results.

const idleOnly: ReadonlySet<string> = new Set(['session-1']);

test('an idle session with unread subagent results previews a send, and one its process can take warns of nothing', async () => {
  const { view, sends } = renderComposer(new Map(), { idleSessionIds: idleOnly });
  await settlePreview(view);
  assert.equal(view.result.current.sendLosesUnreadResults, false);
  assert.equal(view.result.current.backgroundSendStopReason, null);

  await typeAndSubmit(view);
  assert.equal(sends().length, 1, 'it goes to the idle process, which hands the results to the main agent');
  assert.equal(queueWrites().length, 0);
});

test('a message that would lose the unread results is warned about, and Enter still sends it at once: no queueing', async () => {
  sendCheck = { stopsBackgroundWork: true, reason: 'permissionMode', losesUnreadResults: true };
  const { view, sends } = renderComposer(new Map(), { idleSessionIds: idleOnly });
  await settlePreview(view);
  assert.equal(view.result.current.sendLosesUnreadResults, true, 'warned before the send');
  assert.equal(view.result.current.backgroundSendStopReason, null, 'nothing to queue behind');

  const checksBefore = checks().length;
  await act(async () => { view.result.current.setInput('plan it'); });
  await act(async () => { view.result.current.handleKeyDown(plainEnter()); });
  await waitFor(() => assert.deepEqual(sends().map((frame) => frame.content), ['plan it']));
  assert.equal(queueWrites().length, 0, 'not queued');
  assert.equal(checks().length, checksBefore, 'the send itself asks nothing');
});

test('an edit over an idle process warns, and saves on Enter as usual', async () => {
  const { view, sends } = renderComposer(new Map(), { idleSessionIds: idleOnly });
  await settlePreview(view);
  await beginEdit(view);
  assert.equal(view.result.current.sendLosesUnreadResults, true, 'an edit always starts a new process');
  assert.equal(view.result.current.backgroundSendStopReason, null);

  await act(async () => { view.result.current.setInput('earlier, reworded'); });
  await act(async () => { view.result.current.handleKeyDown(plainEnter()); });
  await waitFor(() => assert.equal(sends().length, 1));
  assert.equal(sends()[0]?.type, 'chat.edit-send');
  assert.equal(view.result.current.editStopConfirmRequested, false, 'no "Save & stop" was asked for');
});

test('a session neither busy nor idle-held sends without asking the server', async () => {
  const { view, sends } = renderComposer(new Map(), { idleSessionIds: new Set(['another-session']) });
  await typeAndSubmit(view);
  assert.equal(sends().length, 1);
  assert.equal(checks().length, 0);
  assert.equal(view.result.current.backgroundSendStopReason, null);
});
