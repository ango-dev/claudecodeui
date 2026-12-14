import assert from 'node:assert/strict';

import { fireEvent, render, waitFor } from '@testing-library/react';
import { describe, it, vi } from 'vitest';

import '@/modules/i18n';
import { buildTranscriptMarkdown } from '@/modules/chat/export/buildTranscriptMarkdown';
import { Markdown } from '@/modules/chat/transcript/Markdown';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { buildQuoteBlock } from '@/modules/chat/utils/quoteReply';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage } from '@/shared/types';
import type * as SharedUtils from '@/shared/utils';

const copiedTexts: string[] = [];
vi.mock('@/shared/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof SharedUtils>()),
  copyTextToClipboard: async (text: string) => {
    copiedTexts.push(text);
    return true;
  },
}));

/**
 * What the user typed is shown as typed, as Claude Code shows it: a prompt
 * holding `python3 -c "print(sum(i*i for i in range(4*10**8)) % 7)"` was drawn
 * as Markdown, so the asterisks turned `i*i for i in range(4*10**8)` into
 * italics and vanished. Only a quote taken from the transcript (the composer
 * writes it as a `>` block) is still drawn as one.
 */

const PROMPT = 'Run this shell command and then reply with the word finished: python3 -c "print(sum(i*i for i in range(4*10**8)) % 7)"';

const userMessage = (content: string): ChatMessage => ({
  type: 'user',
  content,
  timestamp: '2026-12-14T07:50:17.716Z',
});

const renderUserMessage = (content: string) => render(
  <UiPreferencesProvider>
    <MessageComponent message={userMessage(content)} prevMessage={null} createDiff={() => []} provider="claude" />
  </UiPreferencesProvider>,
);

const bubbleOf = (container: HTMLElement) => container.querySelector('.chat-message.user [dir="auto"]') as HTMLElement;

describe('a user message bubble', () => {
  it('shows asterisks, underscores and other Markdown characters as typed', () => {
    const { container } = renderUserMessage(PROMPT);
    const bubble = bubbleOf(container);

    assert.equal(bubble.textContent, PROMPT);
    assert.equal(bubble.querySelector('em, strong'), null);
  });

  it('keeps line breaks, indentation and headings-looking lines as typed', () => {
    const typed = '# not a heading\n  - not a list\n\n1. not numbered\n`not code`';
    const { container } = renderUserMessage(typed);
    const bubble = bubbleOf(container);

    assert.equal(bubble.textContent, typed);
    assert.equal(bubble.querySelector('h1, ul, ol, code'), null);
  });

  it('still links a web address', () => {
    const { container } = renderUserMessage('see https://example.com/a_b*c, then reply');
    const link = bubbleOf(container).querySelector('a');

    assert.equal(link?.getAttribute('href'), 'https://example.com/a_b*c');
    assert.equal(bubbleOf(container).textContent, 'see https://example.com/a_b*c, then reply');
  });

  it('still draws a quote taken from the transcript as a quote, with the text under it literal', () => {
    const quote = buildQuoteBlock('the *answer* is 42', { sessionId: 'session-2', title: 'Earlier chat' });
    const { container } = renderUserMessage(`${quote}\n\nwhy is i*i here?`);
    const bubble = bubbleOf(container);

    const blockquote = bubble.querySelector('blockquote');
    assert.ok(blockquote, 'the quote is drawn as a blockquote');
    assert.match(blockquote.textContent ?? '', /the answer is 42/);
    assert.ok(blockquote.querySelector('a[href="/session/session-2"]'), 'its attribution still links to the source');
    assert.match(bubble.textContent ?? '', /why is i\*i here\?$/);
  });
});

describe('copying a user message', () => {
  it('copies what was typed, from the button and from the right-click menu', async () => {
    const { container, getByRole, getAllByRole } = renderUserMessage(PROMPT);

    copiedTexts.length = 0;
    fireEvent.click(getAllByRole('button').find((button) => /copy/i.test(button.getAttribute('aria-label') ?? ''))!);
    await waitFor(() => assert.deepEqual(copiedTexts, [PROMPT]));

    fireEvent.contextMenu(container.querySelector('.chat-message.user')!, { clientX: 10, clientY: 10 });
    fireEvent.click(getByRole('menuitem', { name: 'Copy message' }));
    await waitFor(() => assert.deepEqual(copiedTexts, [PROMPT, PROMPT]));
  });
});

describe('a user message in the Markdown export', () => {
  it('reads as typed once the exported file is rendered', () => {
    const markdown = buildTranscriptMarkdown({
      sessionTitle: 'Session',
      provider: 'claude',
      exportedAt: new Date('2026-12-14T08:00:00.000Z'),
      messages: [userMessage('i*i and __init__\nsecond line')],
      createDiff: () => [],
    });

    assert.match(markdown, /i\\\*i and \\_\\_init\\_\\_\\\nsecond line/);
  });

  it('renders back to the typed text, line breaks, indentation and all', () => {
    const typed = '# not a heading\n    indented i*i\n1. not numbered <b>x</b> & more';
    const markdown = buildTranscriptMarkdown({
      sessionTitle: 'Session',
      provider: 'claude',
      exportedAt: new Date('2026-12-14T08:00:00.000Z'),
      messages: [userMessage(typed)],
      createDiff: () => [],
    });
    const userSection = markdown.slice(markdown.indexOf('### You') + '### You'.length).trim();
    const { container } = render(<Markdown>{userSection}</Markdown>);

    assert.equal(container.querySelector('h1, ol, pre, code, b, em'), null);
    assert.equal(
      (container.textContent ?? '').replace(/\u00a0/g, ' '),
      typed,
    );
    assert.equal(container.querySelectorAll('br').length, 2);
  });
});
