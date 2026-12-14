import assert from 'node:assert/strict';

import { createRef } from 'react';
import { render, waitFor } from '@testing-library/react';
import { test } from 'vitest';

import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage } from '@/shared/types';

/**
 * A reply is one row to the reader from its first streamed word to its saved
 * copy, but its React key is made of its timestamp and opening words, and
 * both change under it on the way. Each change used to remount the row: the
 * reply's DOM was rebuilt (losing a selection made in it), and a reveal in
 * progress would start over. The row must stay the same DOM node throughout.
 */

const noop = () => undefined;
const stable = {
  scrollContainerRef: createRef<HTMLDivElement>(),
  textareaRef: createRef<HTMLTextAreaElement>(),
  selectedSession: { id: 'session-1' },
  selectedProject: { projectId: 'project-1', name: 'repo', path: '/repo' },
  providerModels: {},
  providerModelCatalog: {},
  providerModelActions: {},
  createDiff: () => [],
  onGrantToolPermission: () => ({ success: true }),
};

/* eslint-disable @typescript-eslint/no-explicit-any */
const pane = (chatMessages: ChatMessage[], sessionId = 'session-1') => (
  <UiPreferencesProvider>
    <ChatMessagesPane
      {...({
        ...stable,
        selectedSession: { id: sessionId },
        onWheel: noop,
        onTouchMove: noop,
        isLoadingSessionMessages: false,
        isProcessing: true,
        chatMessages,
        currentSessionId: sessionId,
        provider: 'claude',
        setProvider: noop,
        setProviderModel: noop,
        providerModelsLoading: false,
        tasksEnabled: false,
        isTaskMasterInstalled: false,
        onShowAllTasks: null,
        setInput: noop,
        isLoadingMoreMessages: false,
        hasMoreMessages: false,
        totalMessages: chatMessages.length,
        sessionMessagesCount: chatMessages.length,
        visibleMessageCount: 1000,
        visibleMessages: chatMessages,
        loadEarlierMessages: noop,
        revealMessage: noop,
        sendMessage: noop,
        loadAllMessages: noop,
        allMessagesLoaded: true,
        isLoadingAllMessages: false,
        loadAllJustFinished: false,
        showLoadAllOverlay: false,
        showRawParameters: false,
        showThinking: true,
      } as any)}
    />
  </UiPreferencesProvider>
);
/* eslint-enable @typescript-eslint/no-explicit-any */

const PROMPT: ChatMessage = { type: 'user', content: 'How should I refactor the parser?', timestamp: '2026-12-14T10:00:00.000Z' };
const REPLY = 'Split the tokenizer from the evaluator first, then move the callers over one at a time.';
const replyRows = (container: HTMLElement) => [...container.querySelectorAll('.chat-message.assistant')];

test('a reply is the same row from its first streamed words to its saved copy', async () => {
  const streamed = (content: string): ChatMessage => ({ type: 'assistant', content, timestamp: '2026-12-14T10:00:01.000Z', isStreaming: true });
  const view = render(pane([PROMPT, streamed('Split the ')]));
  const [row] = replyRows(view.container);
  assert.ok(row);

  // Its opening words, which its key is made of, are still arriving.
  view.rerender(pane([PROMPT, streamed('Split the tokenizer from the evaluator first, ')]));
  assert.deepEqual(replyRows(view.container), [row], 'while its first words stream in');

  // The provider's final row takes the stream's place, on the provider's clock.
  view.rerender(pane([PROMPT, { type: 'assistant', content: REPLY, timestamp: '2026-12-14T10:00:03.250Z', model: 'claude-sonnet-4-5' }]));
  assert.deepEqual(replyRows(view.container), [row], 'when its final row replaces the stream');

  // The saved copy retires the live row, stamped by the transcript.
  view.rerender(pane([PROMPT, { type: 'assistant', content: `${REPLY}\n`, timestamp: '2026-12-14T10:00:03.900Z', model: 'claude-sonnet-4-5' }]));
  assert.deepEqual(replyRows(view.container), [row], 'when the saved copy replaces the live row');

  // And it keeps that identity on the renders after the change.
  view.rerender(pane([PROMPT, { type: 'assistant', content: `${REPLY}\n`, timestamp: '2026-12-14T10:00:03.900Z', model: 'claude-sonnet-4-5' }, { type: 'user', content: 'Thanks.', timestamp: '2026-12-14T10:01:00.000Z' }]));
  assert.deepEqual(replyRows(view.container), [row]);
  // The text it gained on the way is revealed, not dropped.
  await waitFor(() => assert.match(row.textContent ?? '', /one at a time\./), { timeout: 3000 });
});

test('a different reply appearing as one disappears is a row of its own', () => {
  const view = render(pane([PROMPT, { type: 'assistant', content: 'First answer.', timestamp: '2026-12-14T10:00:01.000Z' }]));
  const [row] = replyRows(view.container);

  view.rerender(pane([PROMPT, { type: 'assistant', content: 'A regenerated, different answer.', timestamp: '2026-12-14T10:00:09.000Z' }]));
  const [next] = replyRows(view.container);
  assert.notEqual(next, row);
});

test('another conversation\'s reply with the same words is not taken for this one', () => {
  const reply: ChatMessage = { type: 'assistant', content: 'Done.', timestamp: '2026-12-14T10:00:01.000Z' };
  const view = render(pane([PROMPT, reply]));
  const [row] = replyRows(view.container);

  view.rerender(pane([PROMPT, { ...reply, timestamp: '2026-12-13T08:00:00.000Z' }], 'session-2'));
  assert.notEqual(replyRows(view.container)[0], row);
});
