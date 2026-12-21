import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, it, vi } from 'vitest';

import '@/modules/i18n';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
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

const renderMessage = (type: 'user' | 'assistant', content: string) => render(
  <UiPreferencesProvider>
    <MessageComponent
      message={{ type, content, timestamp: '2026-12-21T07:50:17.716Z', transcriptAnchorId: 'row-1' } as ChatMessage}
      prevMessage={null}
      createDiff={() => []}
      provider="claude"
      onEditMessage={() => {}}
    />
  </UiPreferencesProvider>,
);

/** Whether an element or one it sits in is hidden unless the screen is touch-only. */
const isTouchOnly = (element: HTMLElement) => element.closest('.hidden') !== null;

/**
 * The copy button was shown on touch screens only, leaving a computer with
 * just the right-click menu, which nobody finds.
 */
describe('copying a message with a mouse', () => {
  beforeEach(() => { copiedTexts.length = 0; });

  it('a reply shows its copy button and format picker, and copies in either format', async () => {
    renderMessage('assistant', 'the **answer** is 42');
    const copy = screen.getByRole('button', { name: 'Copy message' });
    const picker = screen.getByRole('button', { name: 'Select copy format' });
    assert.equal(isTouchOnly(copy), false);
    assert.equal(isTouchOnly(picker), false);

    fireEvent.click(copy);
    await waitFor(() => assert.deepEqual(copiedTexts, ['the **answer** is 42']));

    fireEvent.click(picker);
    fireEvent.click(screen.getByRole('button', { name: 'Copy as text' }));
    fireEvent.click(screen.getByRole('button', { name: /copied|copy message/i }));
    await waitFor(() => assert.equal(copiedTexts[1], 'the answer is 42'));
  });

  it('the user\'s own message shows copy, while edit stays in the right-click menu', () => {
    renderMessage('user', 'run the tests');
    assert.equal(isTouchOnly(screen.getByRole('button', { name: 'Copy message' })), false);
    assert.equal(isTouchOnly(screen.getByRole('button', { name: /edit/i })), true);
  });
});
