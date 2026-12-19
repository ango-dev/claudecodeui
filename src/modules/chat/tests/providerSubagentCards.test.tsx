import { describe, expect, it } from 'vitest';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage, NormalizedMessage } from '@/shared/types';

/**
 * Codex and Antigravity subagent cards used to open onto nothing. These feed
 * the rows the backend now sends for them — live, the agent's own rows
 * stamped with `parentToolUseId`; after a reload, the card's `subagentTools` —
 * through the transcript's projection and draw the card, then open it.
 */

const row = (id: string, fields: Partial<NormalizedMessage>): NormalizedMessage => ({
  id,
  sessionId: 'session-1',
  timestamp: '2026-12-19T07:16:31.000Z',
  provider: 'codex',
  kind: 'text',
  ...fields,
});

function renderCard(message: ChatMessage, provider: string) {
  return render(
    <UiPreferencesProvider>
      <MessageComponent message={message} prevMessage={null} createDiff={() => []} provider={provider} />
    </UiPreferencesProvider>,
  );
}

const openCard = () => fireEvent.click(screen.getByRole('button', { expanded: false }));

describe('a Codex subagent card', () => {
  it('opens onto the agent\'s live steps, folded in from its own thread, and its answer', () => {
    // The rows the Codex runtime sends for a `spawn_agent` (shapes from codex app-server 0.177.4).
    const messages = normalizedToChatMessages([
      row('spawn_1', {
        kind: 'tool_use', toolName: 'Task', toolId: 'spawn_1', toolInput: { description: 'Worker' },
        subagent: { id: 'thread-child', description: 'Worker', status: 'completed', model: 'gpt-test' },
      }),
      row('thread-child:rs_3', { kind: 'thinking', content: 'Child thinking about files', parentToolUseId: 'spawn_1' }),
      row('thread-child:child_call_1', {
        kind: 'tool_use', toolName: 'Bash', toolId: 'thread-child:child_call_1', toolInput: { command: 'echo child-work' }, parentToolUseId: 'spawn_1',
      }),
      row('thread-child:child_call_1_result', {
        kind: 'tool_result', toolId: 'thread-child:child_call_1', content: 'child-work\n', parentToolUseId: 'spawn_1',
      }),
      row('thread-child:msg_4', { kind: 'text', role: 'assistant', content: 'Looked at the files', parentToolUseId: 'spawn_1' }),
      row('spawn_1_result', { kind: 'tool_result', toolId: 'spawn_1', content: 'Child result: found README.md' }),
    ]);
    expect(messages).toHaveLength(1);

    const { container } = renderCard(messages[0], 'codex');
    expect(container.textContent).toContain('Worker');
    expect(container.textContent).not.toContain('echo child-work');

    openCard();
    expect(container.textContent).toContain('Child thinking about files');
    expect(container.textContent).toContain('echo child-work');
    expect(container.textContent).toContain('Looked at the files');
    expect(container.textContent).toContain('Child result: found README.md');
    expect(container.textContent).not.toContain('did not report');
  });

  it('opens onto the timeline a reload attaches, with a failed agent shown as failed', () => {
    const [message] = normalizedToChatMessages([
      row('spawn_b', {
        kind: 'tool_use', toolName: 'Task', toolId: 'spawn_b', toolInput: JSON.stringify({ description: 'Writer', prompt: 'Write the notes' }),
        subagent: { id: 'thread-b', description: 'Writer', status: 'failed', activityCount: 1 },
        subagentTools: [{ kind: 'tool', toolId: 'child_call_1', toolName: 'Bash', toolInput: { command: 'echo b' }, toolResult: { content: 'b', isError: false } }],
        toolResult: { content: 'We\u2019re currently experiencing high demand', isError: true },
      }),
    ]);
    const { container } = renderCard(message, 'codex');
    expect(container.textContent).toContain('failed');

    openCard();
    expect(container.textContent).toContain('Write the notes');
    expect(container.textContent).toContain('echo b');
    expect(container.textContent).toContain('high demand');
  });
});

describe('an Antigravity subagent card', () => {
  it('shows the task, the result and a note when agy reported none of the agent\'s steps', () => {
    const [message] = normalizedToChatMessages([
      row('agy_tool_sub-c', {
        provider: 'antigravity',
        kind: 'tool_use', toolName: 'Task', toolId: 'sub-c',
        toolInput: { subagent_type: 'browser_subagent', description: 'Open the docs', prompt: 'Open example.com' },
        subagent: { id: 'sub-c', type: 'browser_subagent', description: 'Open the docs', status: 'completed', activityUnavailable: true },
      }),
      row('agy_tool_sub-c_result', { provider: 'antigravity', kind: 'tool_result', toolId: 'sub-c', content: 'The page says hello' }),
    ]);
    const { container } = renderCard(message, 'antigravity');

    openCard();
    expect(container.textContent).toContain('Open example.com');
    expect(container.textContent).toContain('The page says hello');
    expect(container.textContent).toContain('did not report this agent\u2019s individual steps');
  });

  it('shows a running agent\'s live steps, and says it is waiting before the first one', () => {
    const card = row('agy_tool_sub-a', {
      provider: 'antigravity',
      kind: 'tool_use', toolName: 'Task', toolId: 'sub-a',
      toolInput: { subagent_type: 'invoke_subagent', description: 'Survey the repo', prompt: 'List what is in the repo' },
      subagent: { id: 'child-a', type: 'invoke_subagent', description: 'Survey the repo', status: 'running' },
    });
    const empty = renderCard(normalizedToChatMessages([card])[0], 'antigravity');
    fireEvent.click(empty.getByRole('button', { expanded: false }));
    expect(empty.container.textContent).toContain('Waiting for the agent\u2019s first step');
    empty.unmount();

    const [message] = normalizedToChatMessages([
      card,
      row('child-a:call_1', {
        provider: 'antigravity', kind: 'tool_use', toolName: 'Bash', toolId: 'child-a:call_1', toolInput: { command: 'ls' }, parentToolUseId: 'sub-a',
      }),
      row('text', { provider: 'antigravity', kind: 'text', role: 'assistant', content: 'Found README.md', parentToolUseId: 'sub-a' }),
    ]);
    const { container } = renderCard(message, 'antigravity');
    openCard();
    expect(container.textContent).toContain('running');
    expect(container.textContent).toContain('Found README.md');
    expect(container.textContent).not.toContain('Waiting for');
  });
});
