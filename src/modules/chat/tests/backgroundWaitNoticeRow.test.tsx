import { act, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage, NormalizedMessage } from '@/shared/types';

/**
 * The row saying CloudCLI stopped waiting for a session's background work:
 * drawn as a notice, and kept once when the client has it live and then reads
 * the history, which carries it under the same id.
 */

const SESSION_ID = 'session-bg-wait';
const SIX_HOURS = 6 * 60 * 60 * 1000;

const sessionMessages = vi.fn();
vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

const row = (fields: Partial<NormalizedMessage>): NormalizedMessage => ({
  id: fields.id || Math.random().toString(36).slice(2),
  sessionId: SESSION_ID,
  timestamp: '2026-12-15T09:00:00.000Z',
  provider: 'claude',
  kind: 'text',
  role: 'assistant',
  ...fields,
} as NormalizedMessage);

const notice = (silentForMs: number) => row({
  id: 'session_notice_n1',
  content: 'This session stopped waiting for its background work…',
  backgroundWaitNotice: { silentForMs },
});

const renderMessage = (message: ChatMessage) =>
  render(
    <UiPreferencesProvider>
      <MessageComponent message={message} prevMessage={null} createDiff={() => []} provider="claude" />
    </UiPreferencesProvider>,
  );

afterEach(() => {
  sessionMessages.mockReset();
});

describe('background-wait notice row', () => {
  it('is drawn as a notice from CloudCLI that says how long and how to change it', () => {
    const [converted] = normalizedToChatMessages([notice(SIX_HOURS)]);
    expect(converted.backgroundWaitNotice).toEqual({ silentForMs: SIX_HOURS });

    const { container } = renderMessage(converted);
    const note = container.querySelector('[role="note"]');
    expect(note?.textContent).toBe(
      'This session stopped waiting for its background work after 6 hours with no activity, so monitors or wake-ups it scheduled will not report back. '
      + 'To wait longer, set CLAUDE_BG_WAIT_CEILING_MS (in milliseconds, 0 for no limit) in CloudCLI\'s environment and restart CloudCLI.',
    );
    // No agent avatar, copy or speak controls: the agent did not say this.
    expect(container.querySelector('button')).toBeNull();
  });

  it('says a Codex session stopped waiting for its subagents, and names Codex\'s own setting', () => {
    const [converted] = normalizedToChatMessages([row({
      id: 'session_notice_codex',
      provider: 'codex',
      content: 'This session stopped waiting for its subagents…',
      backgroundWaitNotice: { silentForMs: SIX_HOURS, waitedFor: 'subagents' },
    })]);
    expect(converted.backgroundWaitNotice).toEqual({ silentForMs: SIX_HOURS, waitedFor: 'subagents' });

    const { container } = renderMessage(converted);
    expect(container.querySelector('[role="note"]')?.textContent).toBe(
      'This session stopped waiting for its subagents after 6 hours with no activity, so any it was still waiting on will not report back. '
      + 'To wait longer, set CODEX_BG_WAIT_CEILING_MS (in milliseconds, 0 for no limit) in CloudCLI\'s environment and restart CloudCLI.',
    );
  });

  it('names a short limit in minutes', () => {
    const [converted] = normalizedToChatMessages([notice(45 * 60 * 1000)]);
    const { container } = renderMessage(converted);
    expect(container.querySelector('[role="note"]')?.textContent).toMatch(/after 45 minutes with no activity/);
  });

  it('is kept once when the history read after it arrived live carries it too', async () => {
    const reply = row({ id: 'reply-1', content: 'Wake-up scheduled.', timestamp: '2026-12-15T03:00:00.000Z' });
    const liveNotice = notice(SIX_HOURS);
    let historyRows: NormalizedMessage[] = [reply];
    sessionMessages.mockImplementation(async () => ({
      ok: true,
      json: async () => ({ data: { messages: historyRows, total: historyRows.length, hasMore: false } }),
    }));

    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const store = renderHook(() => useSessionStore());
    await act(async () => {
      await store.result.current.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
    });
    act(() => {
      store.result.current.appendRealtime(SESSION_ID, liveNotice);
    });

    // The page re-reads the history, which now holds the stored copy.
    historyRows = [reply, { ...liveNotice }];
    await act(async () => {
      await store.result.current.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
    });

    const notices = store.result.current.getMessages(SESSION_ID).filter((message) => message.backgroundWaitNotice);
    expect(notices).toHaveLength(1);
    expect(notices[0].id).toBe('session_notice_n1');
  });
});
