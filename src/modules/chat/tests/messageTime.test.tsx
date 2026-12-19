import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRef } from 'react';
import { fireEvent, render } from '@testing-library/react';

import '@/modules/i18n';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage, NormalizedMessage, ToolGroupItem } from '@/shared/types';

const createDiff = createCachedDiffCalculator();

const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 11, 19, 10, minute, second)).toISOString();

const renderRow = (message: ChatMessage, prevMessage: ChatMessage | null = null) => render(
  <UiPreferencesProvider>
    <MessageComponent message={message} prevMessage={prevMessage} createDiff={createDiff} provider="claude" showThinking />
  </UiPreferencesProvider>,
);

/** Every rendered row time, as the ISO instant it stands for. */
const renderedTimes = (container: ParentNode) =>
  Array.from(container.querySelectorAll('time')).map((element) => element.getAttribute('datetime'));

const readRow = (minute: number): ChatMessage => ({
  type: 'assistant',
  content: '',
  timestamp: at(minute),
  isToolUse: true,
  toolName: 'Read',
  toolInput: JSON.stringify({ file_path: `/repo/src/file-${minute}.ts` }),
});

const bashRow = (minute: number): ChatMessage => ({
  type: 'assistant',
  content: '',
  timestamp: at(minute),
  isToolUse: true,
  toolName: 'Bash',
  toolId: `bash-${minute}`,
  toolInput: JSON.stringify({ command: `echo ${minute}` }),
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('agent rows show when they happened', () => {
  it('an assistant reply shows its time in its footer, as the user bubble does', () => {
    const user: ChatMessage = { type: 'user', content: 'hi', timestamp: at(41) };
    const reply: ChatMessage = { type: 'assistant', content: 'Hello there.', timestamp: at(42) };
    // A reply directly under another reply is grouped with it; it still gets its own time.
    const followUp: ChatMessage = { type: 'assistant', content: 'Anything else?', timestamp: at(43) };

    expect(renderedTimes(renderRow(user).container)).toEqual([at(41)]);
    expect(renderedTimes(renderRow(reply, user).container)).toEqual([at(42)]);
    expect(renderedTimes(renderRow(followUp, reply).container)).toEqual([at(43)]);
  });

  it('formats the time as the user bubble always has, and gives the full date on hover', () => {
    const { container } = renderRow({ type: 'assistant', content: 'Done.', timestamp: at(42, 13) });
    const time = container.querySelector('time')!;

    expect(time.textContent).toContain(new Date(at(42, 13)).toLocaleTimeString());
    expect(time.getAttribute('title')).toContain('2026');
    expect(time.className).toContain('text-muted-foreground');
  });

  it('a tool row, a command, a thinking block and a subagent card each show one time', () => {
    const thinking: ChatMessage = { type: 'assistant', content: 'Let me look.', timestamp: at(1), isThinking: true };
    const subagent: ChatMessage = {
      type: 'assistant',
      content: '',
      timestamp: at(4),
      isToolUse: true,
      toolName: 'Task',
      toolId: 'task-1',
      isSubagentContainer: true,
      toolInput: JSON.stringify({ subagent_type: 'Explore', description: 'Survey the repo' }),
    };

    expect(renderedTimes(renderRow(thinking).container)).toEqual([at(1)]);
    expect(renderedTimes(renderRow(readRow(2)).container)).toEqual([at(2)]);
    expect(renderedTimes(renderRow(bashRow(3)).container)).toEqual([at(3)]);
    expect(renderedTimes(renderRow(subagent).container)).toEqual([at(4)]);
  });

  it("a subagent card's steps each show their own time, and a step without one shows none", () => {
    const subagent: ChatMessage = {
      type: 'assistant',
      content: '',
      timestamp: at(20),
      isToolUse: true,
      toolName: 'Task',
      toolId: 'task-2',
      isSubagentContainer: true,
      toolInput: JSON.stringify({ subagent_type: 'Explore', description: 'Survey the repo' }),
      subagent: { id: 'agent-1', type: 'Explore', status: 'completed' },
      subagentActivity: [
        { kind: 'thinking', content: 'Where to start', timestamp: at(21) },
        { kind: 'tool', toolId: 'sub-bash', toolName: 'Bash', toolInput: JSON.stringify({ command: 'ls' }), timestamp: at(22) },
        { kind: 'text', content: 'Found README.md', timestamp: at(23) },
        // As an agy replay reports it: no time of its own.
        { kind: 'tool', toolId: 'sub-read', toolName: 'Read', toolInput: JSON.stringify({ file_path: '/repo/README.md' }) },
      ],
    };
    const { container } = renderRow(subagent);
    fireEvent.click(container.querySelector<HTMLElement>('button[aria-expanded]')!);

    // The card's own time follows the card in the document: it sits in the column beside it.
    expect(renderedTimes(container)).toEqual([at(21), at(22), at(23), at(20)]);
  });

  it("CloudCLI's notices show the time they were posted", () => {
    const restart: ChatMessage = { type: 'assistant', content: '', timestamp: at(5), restartNotice: { outcome: 'resumed' } };
    const waited: ChatMessage = { type: 'assistant', content: '', timestamp: at(6), backgroundWaitNotice: { silentForMs: 600_000 } };

    for (const [notice, minute] of [[restart, 5], [waited, 6]] as const) {
      const { container } = renderRow(notice);
      expect(renderedTimes(container)).toEqual([at(minute)]);
      // Beside the notice, not in it: the note says only what CloudCLI said.
      expect(container.querySelector('[role="note"] time')).toBeNull();
    }
  });

  it('a row without a real time shows none, never a made-up one', () => {
    const missing = [undefined, null, '', 'not a date'] as unknown as ChatMessage['timestamp'][];
    for (const timestamp of missing) {
      for (const message of [
        { type: 'assistant', content: 'Reply', timestamp },
        { ...readRow(0), timestamp },
        { type: 'user', content: 'Prompt', timestamp },
      ] as ChatMessage[]) {
        const { container, unmount } = renderRow(message);
        expect(container.querySelector('time')).toBeNull();
        expect(container.textContent).not.toContain('Invalid Date');
        unmount();
      }
    }
  });
});

describe('a tool row keeps the time its call started', () => {
  const toolUse: NormalizedMessage = {
    id: 'use-1',
    sessionId: 's1',
    provider: 'codex',
    kind: 'tool_use',
    timestamp: at(10),
    toolName: 'Bash',
    toolId: 'call-1',
    toolInput: { command: 'npm test' },
  } as NormalizedMessage;
  const toolResult: NormalizedMessage = {
    id: 'result-1',
    sessionId: 's1',
    provider: 'codex',
    kind: 'tool_result',
    timestamp: at(14),
    toolId: 'call-1',
    content: 'ok',
  } as NormalizedMessage;

  it('when its result arrives later', () => {
    const [running] = normalizedToChatMessages([toolUse]);
    const view = renderRow(running);
    expect(renderedTimes(view.container)).toEqual([at(10)]);

    const [finished] = normalizedToChatMessages([toolUse, toolResult]);
    expect(finished.toolResult).toBeTruthy();
    view.rerender(
      <UiPreferencesProvider>
        <MessageComponent message={finished} prevMessage={null} createDiff={createDiff} provider="codex" showThinking />
      </UiPreferencesProvider>,
    );
    expect(renderedTimes(view.container)).toEqual([at(10)]);
  });
});

describe('a collapsed run of commands', () => {
  const group = (): ToolGroupItem => {
    const messages = [bashRow(42), bashRow(43), bashRow(44)];
    return { _isGroup: true, toolName: 'Bash', messages, timestamp: messages[0].timestamp, preview: 'echo 42' };
  };

  it('shows the first command time on its header, the whole span on hover, and each row its own once opened', () => {
    const { container } = render(
      <UiPreferencesProvider>
        <ToolGroupContainer
          group={group()}
          prevMessage={null}
          createDiff={createDiff}
          getMessageKey={(message) => String(message.timestamp)}
          provider="claude"
        />
      </UiPreferencesProvider>,
    );
    const header = container.querySelector<HTMLElement>('.chat-message > button')!;

    const headerTime = header.querySelector('time')!;
    expect(headerTime.getAttribute('datetime')).toBe(at(42));
    expect(headerTime.getAttribute('title')).toContain(' – ');

    fireEvent.click(header);
    const rowTimes = Array.from(container.querySelectorAll('time'))
      .filter((element) => !header.contains(element))
      .map((element) => element.getAttribute('datetime'));
    expect(rowTimes).toEqual([at(42), at(43), at(44)]);
  });
});

describe('row times while a reply streams', () => {
  const noop = () => undefined;
  const stable = {
    scrollContainerRef: createRef<HTMLDivElement>(),
    olderSpacerRef: createRef<HTMLDivElement>(),
    textareaRef: createRef<HTMLTextAreaElement>(),
    selectedSession: { id: 'session-1' },
    selectedProject: { projectId: 'project-1', name: 'repo', path: '/repo' },
    providerModels: {},
    providerModelCatalog: {},
    providerModelActions: {},
    createDiff: () => [],
    onGrantToolPermission: () => ({ success: true }),
  };
  const pane = (chatMessages: ChatMessage[]) => {
    const props = {
      ...stable,
      onWheel: noop,
      onTouchMove: noop,
      isLoadingSessionMessages: false,
      chatMessages,
      currentSessionId: 'session-1',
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
      onQuoteInReply: noop,
      onOpenQuoteSource: noop,
    };
    return (
      <UiPreferencesProvider>
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <ChatMessagesPane {...(props as any)} />
      </UiPreferencesProvider>
    );
  };

  it('are formatted once, not again on every stream tick', () => {
    const history: ChatMessage[] = [
      { type: 'user', content: 'Run the checks', timestamp: at(0) },
      bashRow(1), bashRow(2), bashRow(3),
      readRow(4),
      { type: 'assistant', content: 'Checks pass.', timestamp: at(5) },
    ];
    let streaming: ChatMessage = { type: 'assistant', content: 'Next', timestamp: at(6), isStreaming: true };
    const view = render(pane([...history, streaming]));
    expect(view.container.querySelectorAll('time').length).toBeGreaterThan(0);

    const formatTime = vi.spyOn(Date.prototype, 'toLocaleTimeString');
    for (let tick = 1; tick <= 3; tick += 1) {
      streaming = { ...streaming, content: `${streaming.content} token${tick}` };
      view.rerender(pane([...history, streaming]));
    }

    // The streaming row re-renders on each tick, but its time has not changed.
    expect(formatTime).not.toHaveBeenCalled();

    // A row that does arrive is formatted: the spy is watching the right call.
    view.rerender(pane([...history, { ...streaming, isStreaming: false }, readRow(7)]));
    expect(formatTime).toHaveBeenCalled();
  });
});
