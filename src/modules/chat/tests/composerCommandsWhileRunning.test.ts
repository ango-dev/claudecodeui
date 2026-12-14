import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import type { PermissionMode, Project } from '@/shared/types';

/**
 * A slash command typed while a reply runs is handled as it would be once the
 * reply ends — never queued as its literal text.
 *
 * The queue branch ran before slash-command interception, so `/help`,
 * `/clear` or a custom command typed mid-reply was queued as the text
 * "/clear", and the server later sent it to the agent as a turn. Now a
 * command this app runs itself runs at once (or, for `/clear`, is refused
 * until the turn ends); a custom command is expanded and its prompt queued;
 * only a command the provider runs (`/compact`) is queued as typed. The same
 * holds for "Queue separately". Scheduling refuses only the built-ins: a
 * custom command is scheduled as typed and named, and the server expands it
 * when it sends the message.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };

const BUILT_IN = ['/help', '/clear', '/cost'].map((name) => ({
  name, description: name, namespace: 'builtin', metadata: { type: 'builtin' },
}));
const CLI = [{ name: '/compact', description: 'Compact', namespace: 'cli', metadata: { type: 'cli' } }];
const CUSTOM = [{
  name: '/review',
  path: '/tmp/project-one/.claude/commands/review.md',
  namespace: 'project',
  description: 'Review the diff',
}];
const EXPANDED_REVIEW = 'Review the current diff carefully.';
// Long enough to become a pasted-text card rather than typed text.
const PASTED_TEXT = Array.from({ length: 40 }, (_, index) => `pasted line ${index + 1}`).join('\n');

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const requests: Array<{ url: string; method: string; body: Record<string, unknown> | undefined }> = [];
let sessionCounter = 0;

beforeEach(() => {
  requests.length = 0;
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    requests.push({ url, method: init?.method ?? 'GET', body });
    if (url === '/api/commands/list') {
      return jsonResponse({ builtIn: BUILT_IN, cli: CLI, custom: CUSTOM, count: 5 });
    }
    if (url.startsWith('/api/providers/claude/skills')) {
      return jsonResponse({ success: true, data: { skills: [] } });
    }
    if (url === '/api/commands/execute') {
      const commandName = String(body?.commandName);
      return commandName === '/review'
        ? jsonResponse({ type: 'custom', command: commandName, content: EXPANDED_REVIEW, hasBashCommands: false })
        : jsonResponse({ type: 'builtin', action: commandName.slice(1), data: {} });
    }
    return jsonResponse([]);
  }));
});

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  vi.unstubAllGlobals();
  localStorage.clear();
});

const renderBusyComposer = async () => {
  sessionCounter += 1;
  const session = { id: `session-commands-${sessionCounter}` };
  const added: Array<{ type?: string; content?: unknown }> = [];
  const onClearContext = vi.fn();
  const view = renderHook(() =>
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
      addMessage: (message) => { added.push(message as { type?: string; content?: unknown }); },
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
      onClearContext,
    }),
  );
  await waitFor(() => assert.equal(view.result.current.slashCommandsCount, 5));
  return { view, added, onClearContext };
};

type Composer = Awaited<ReturnType<typeof renderBusyComposer>>;

const typeAndSubmit = async ({ view }: Composer, text: string, choice?: 'queueSeparately') => {
  await act(async () => { view.result.current.setInput(text); });
  await act(async () => {
    if (choice) {
      await view.result.current.handleSendMenuChoice(choice);
    } else {
      await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
    }
    // A custom command's expanded body is submitted on the next tick.
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
};

const executed = () => requests
  .filter((request) => request.url === '/api/commands/execute')
  .map((request) => request.body?.commandName);
const queuedContents = ({ view }: Composer) => view.result.current.queuedDrafts.map((draft) => draft.content);

test('a built-in command runs at once instead of being queued', async () => {
  const composer = await renderBusyComposer();

  await typeAndSubmit(composer, '/help');

  await waitFor(() => assert.deepEqual(executed(), ['/help']));
  assert.deepEqual(queuedContents(composer), []);
  assert.equal(composer.view.result.current.commandModalPayload?.kind, 'help');
  assert.equal(composer.view.result.current.input, '');
});

test('/clear is refused until the turn ends, and stays in the composer', async () => {
  const composer = await renderBusyComposer();

  await typeAndSubmit(composer, '/clear');

  assert.deepEqual(queuedContents(composer), []);
  assert.deepEqual(executed(), []);
  assert.equal(composer.onClearContext.mock.calls.length, 0, 'the running turn keeps its context');
  assert.equal(composer.view.result.current.input, '/clear');
  assert.ok(
    composer.added.some((message) => /\/clear/.test(String(message.content)) && /finish/i.test(String(message.content))),
    'says why, and when it can be used',
  );
});

test('a command the provider runs itself is queued as typed', async () => {
  const composer = await renderBusyComposer();

  await typeAndSubmit(composer, '/compact');

  assert.deepEqual(queuedContents(composer), ['/compact']);
  assert.deepEqual(executed(), []);
});

test('a custom command is expanded, and its prompt is what is queued', async () => {
  const composer = await renderBusyComposer();

  await typeAndSubmit(composer, '/review src');

  await waitFor(() => assert.deepEqual(queuedContents(composer), [EXPANDED_REVIEW]));
  assert.deepEqual(executed(), ['/review']);
});

test('Queue separately follows the same rule, and keeps a custom command separate', async () => {
  const composer = await renderBusyComposer();

  await typeAndSubmit(composer, '/cost', 'queueSeparately');
  await waitFor(() => assert.deepEqual(executed(), ['/cost']));
  assert.deepEqual(queuedContents(composer), []);

  await typeAndSubmit(composer, '/review', 'queueSeparately');
  await waitFor(() => assert.deepEqual(queuedContents(composer), [EXPANDED_REVIEW]));
  assert.equal(composer.view.result.current.queuedDrafts[0]?.separate, true);
});

test('a built-in command is not scheduled; a custom command is, as typed and named; a provider command is, as typed', async () => {
  const composer = await renderBusyComposer();
  const schedule = vi.fn(async (_text: string, _details: { customCommand: string | null }) => true);

  for (const text of ['/clear', '/help', 'help', '/cost now']) {
    await act(async () => { composer.view.result.current.setInput(text); });
    await act(async () => { await composer.view.result.current.submitDraftAction(schedule); });
    assert.equal(composer.view.result.current.input, text, 'a refused built-in stays in the composer');
  }
  assert.equal(schedule.mock.calls.length, 0);
  assert.equal(composer.added.length, 4, 'each refusal says why');
  assert.ok(composer.added.every((message) => /can't be scheduled/.test(String(message.content))));

  // A custom command is scheduled as typed — never expanded now, so its file
  // is read when the message is sent — and named for the server to expand.
  await act(async () => { composer.view.result.current.setInput('/review src\nand tests'); });
  await act(async () => { await composer.view.result.current.submitDraftAction(schedule); });
  assert.deepEqual(schedule.mock.calls, [['/review src\nand tests', { customCommand: '/review' }]]);
  assert.deepEqual(executed(), [], 'nothing is expanded at scheduling time');
  assert.equal(composer.view.result.current.input, '', 'it left the composer');

  await act(async () => { composer.view.result.current.setInput('/compact'); });
  await act(async () => { await composer.view.result.current.submitDraftAction(schedule); });
  assert.deepEqual(schedule.mock.calls[1], ['/compact', { customCommand: null }]);

  // Text that only mentions a command is a plain message.
  await act(async () => { composer.view.result.current.setInput('please run /review later'); });
  await act(async () => { await composer.view.result.current.submitDraftAction(schedule); });
  assert.deepEqual(schedule.mock.calls[2], ['please run /review later', { customCommand: null }]);
  assert.equal(composer.added.length, 4, 'nothing else was refused');
});

test('a scheduled custom command keeps pasted text as its argument text', async () => {
  const composer = await renderBusyComposer();
  const schedule = vi.fn(async (_text: string, _details: { customCommand: string | null }) => true);

  await act(async () => { composer.view.result.current.setInput('/review'); });
  await act(async () => {
    composer.view.result.current.handlePaste({
      clipboardData: { getData: (type: string) => (type === 'text/plain' ? PASTED_TEXT : ''), items: [], files: [] },
      preventDefault: () => undefined,
    } as never);
  });
  assert.equal(composer.view.result.current.pastedTexts.length, 1, 'the paste became a card');
  await act(async () => { await composer.view.result.current.submitDraftAction(schedule); });

  assert.deepEqual(schedule.mock.calls, [[`/review\n\n${PASTED_TEXT}`, { customCommand: '/review' }]]);
});
