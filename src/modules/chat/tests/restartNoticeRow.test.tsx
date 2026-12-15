import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import '@/modules/i18n';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage, NormalizedMessage } from '@/shared/types';

const row = (fields: Partial<NormalizedMessage>): NormalizedMessage => ({
  id: fields.id || Math.random().toString(36).slice(2),
  sessionId: 's1',
  timestamp: '2026-12-15T03:00:00.000Z',
  provider: 'claude',
  kind: 'text',
  role: 'assistant',
  ...fields,
} as NormalizedMessage);

const renderMessage = (message: ChatMessage) =>
  render(
    <UiPreferencesProvider>
      <MessageComponent message={message} prevMessage={null} createDiff={() => []} provider="claude" />
    </UiPreferencesProvider>,
  );

describe('restart notice row', () => {
  it('stays a row of its own, flagged, between the cut-off reply and the resume turn', () => {
    const converted = normalizedToChatMessages([
      row({ content: 'working on it' }),
      row({ id: 'session_notice_1', content: 'CloudCLI restarted…', restartNotice: { outcome: 'resumed' } }),
      row({ role: 'user', content: 'CloudCLI restarted while you were working…' }),
    ]);

    expect(converted.map((message) => message.restartNotice ?? null)).toEqual([null, { outcome: 'resumed' }, null]);
  });

  it('is drawn as a notice from CloudCLI, not as an agent reply', () => {
    const [notice] = normalizedToChatMessages([
      row({ content: 'CloudCLI restarted…', restartNotice: { outcome: 'resumed' } }),
    ]);
    const { container } = renderMessage(notice);

    const note = container.querySelector('[role="note"]');
    expect(note?.textContent).toBe('CloudCLI restarted while this session was working. It was resumed automatically.');
    // No agent avatar, copy or speak controls: the agent did not say this.
    expect(container.querySelector('button')).toBeNull();
  });

  it('says why a session was left stopped', () => {
    const [notice] = normalizedToChatMessages([
      row({ content: 'CloudCLI restarted…', restartNotice: { outcome: 'not_resumed', reason: 'crash_loop' } }),
    ]);
    const { container } = renderMessage(notice);

    expect(container.querySelector('[role="note"]')?.textContent).toMatch(/resumed shortly before this restart/);
  });
});
