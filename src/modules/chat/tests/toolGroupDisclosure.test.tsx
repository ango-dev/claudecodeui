import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { ChatMessage, ToolGroupItem } from '@/shared/types';
import { TranscriptRenderContext } from '@/modules/chat/context/TranscriptRenderContext';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';

const createDiff = createCachedDiffCalculator();
const getMessageKey = (message: ChatMessage) => String(message.timestamp);

const readRow = (index: number): ChatMessage => ({
  type: 'assistant',
  content: '',
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  isToolUse: true,
  toolName: 'Read',
  toolInput: JSON.stringify({ file_path: `/repo/src/file-${index}.ts` }),
} as unknown as ChatMessage);

const groupOf = (count: number): ToolGroupItem => {
  const messages = Array.from({ length: count }, (_, index) => readRow(index));
  return { _isGroup: true, toolName: 'Read', messages, timestamp: messages[0].timestamp, preview: 'file-0.ts' };
};

function Group({ group }: { group: ToolGroupItem }) {
  return (
    <ToolGroupContainer
      group={group}
      prevMessage={null}
      createDiff={createDiff}
      getMessageKey={getMessageKey}
      provider="claude"
    />
  );
}

/** jsdom runs no animations; having the API is what tells the transcript that this DOM does. */
function pretendAnimationsRun() {
  Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
}

function preferReducedMotion(reduce: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
    matches: reduce && query.includes('prefers-reduced-motion: reduce'),
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }) as MediaQueryList);
}

/** The group's own row; the tool rows inside it come later in the document. */
const header = () => document.querySelector<HTMLElement>('.chat-message > button')!;
const groupBody = (container: HTMLElement) => container.querySelector<HTMLElement>('.motion-disclosure');
/** A closed group keeps only an empty, hidden placeholder for its body: no rows. */
const isClosed = (body: HTMLElement | null) => Boolean(body?.hidden && body.childElementCount === 0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a group of tool calls in the transcript', () => {
  it('opens with the shared disclosure motion and closes by fading out before it goes', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    const { container } = render(<Group group={groupOf(3)} />);
    expect(isClosed(groupBody(container))).toBe(true);

    fireEvent.click(header());
    const opened = groupBody(container);
    expect(header().getAttribute('aria-expanded')).toBe('true');
    expect(opened?.hasAttribute('data-motion-entering')).toBe(true);
    expect(opened?.textContent).toContain('file-2.ts');

    fireEvent.click(header());
    expect(header().getAttribute('aria-expanded')).toBe('false');
    const leaving = groupBody(container);
    expect(leaving?.hasAttribute('data-motion-exit')).toBe(true);
    expect(leaving?.hasAttribute('inert')).toBe(true);

    fireEvent.animationEnd(leaving!);
    expect(isClosed(groupBody(container))).toBe(true);
  });

  it('snaps open and shut under reduced motion', () => {
    pretendAnimationsRun();
    preferReducedMotion(true);
    const { container } = render(<Group group={groupOf(3)} />);

    fireEvent.click(header());
    expect(groupBody(container)?.hasAttribute('data-motion-entering')).toBe(false);
    expect(groupBody(container)?.textContent).toContain('file-0.ts');

    fireEvent.click(header());
    expect(isClosed(groupBody(container))).toBe(true);
  });

  it('ends open or closed with the last of several quick taps', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    const { container } = render(<Group group={groupOf(3)} />);

    for (let tap = 0; tap < 5; tap += 1) {
      fireEvent.click(header());
    }
    expect(header().getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelectorAll('.motion-disclosure')).toHaveLength(1);
    expect(groupBody(container)?.hasAttribute('data-motion-exit')).toBe(false);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(groupBody(container)?.textContent).toContain('file-1.ts');

    fireEvent.click(header());
    fireEvent.click(header());
    fireEvent.click(header());
    expect(header().getAttribute('aria-expanded')).toBe('false');
    act(() => { vi.advanceTimersByTime(1000); });
    expect(isClosed(groupBody(container))).toBe(true);
  });

  it('does not replay the entrance when an open group re-renders while streaming', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    const view = render(<Group group={groupOf(3)} />);
    fireEvent.click(header());
    act(() => { vi.advanceTimersByTime(1000); });
    expect(groupBody(view.container)?.hasAttribute('data-motion-entering')).toBe(false);

    // The run grows by a call: the group is a new object with one more row.
    view.rerender(<Group group={groupOf(4)} />);
    expect(groupBody(view.container)?.hasAttribute('data-motion-entering')).toBe(false);
    expect(groupBody(view.container)?.textContent).toContain('file-3.ts');
  });

  it('is open and still in an export, with nothing hidden', () => {
    const markup = renderToStaticMarkup(
      <TranscriptRenderContext.Provider value={{ isExporting: true }}>
        <Group group={groupOf(3)} />
      </TranscriptRenderContext.Provider>,
    );

    expect(markup).toContain('file-0.ts');
    expect(markup).toContain('file-2.ts');
    expect(markup).not.toContain('data-motion-entering');
    expect(markup).not.toContain('data-motion-exit');
    expect(markup).not.toMatch(/\shidden(=|\s|>)/);
    expect(markup).not.toContain('inert');
  });
});
