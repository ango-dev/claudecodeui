import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';
import type * as ReactMarkdownModule from 'react-markdown';

/**
 * A reply's markdown is parsed once for as long as it stays in the cache:
 * a row that unmounts (scrolled far away, another session opened) and mounts
 * again with the same text reuses what it rendered. Only rows that have
 * unmounted are kept, so a streaming reply never fills the cache, and the
 * user's own quote-linked turns, which carry handlers of their own, are
 * never kept.
 */

const parses = vi.hoisted(() => ({ count: 0 }));

vi.mock('react-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactMarkdownModule>();
  return {
    ...actual,
    default: (options: Parameters<typeof actual.default>[0]) => {
      parses.count += 1;
      return actual.default(options);
    },
  };
});

const { Markdown } = await import('@/modules/chat/transcript/Markdown');

beforeEach(() => {
  parses.count = 0;
});

test('a reply mounted again after unmounting is not parsed again', () => {
  const text = 'A reply with a **bold** word and a list:\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |';
  const first = render(<Markdown>{text}</Markdown>);
  const firstHtml = first.container.innerHTML;
  first.unmount();
  assert.equal(parses.count, 1);

  const second = render(<Markdown>{text}</Markdown>);
  assert.equal(parses.count, 1);
  assert.equal(second.container.innerHTML, firstHtml);
  second.unmount();

  // Different options are a different entry.
  render(<Markdown breaks>{text}</Markdown>).unmount();
  assert.equal(parses.count, 2);
});

test('text that changes while mounted is cached only as it ended', () => {
  const view = render(<Markdown>{'Streaming one'}</Markdown>);
  view.rerender(<Markdown>{'Streaming one two'}</Markdown>);
  view.rerender(<Markdown>{'Streaming one two three'}</Markdown>);
  view.unmount();
  assert.equal(parses.count, 3);

  render(<Markdown>{'Streaming one two'}</Markdown>).unmount();
  assert.equal(parses.count, 4);
  render(<Markdown>{'Streaming one two three'}</Markdown>).unmount();
  assert.equal(parses.count, 4);
});

test('a quote-linked turn is parsed on every mount', () => {
  const onQuoteClick = vi.fn();
  render(<Markdown onQuoteClick={onQuoteClick}>{'> quoted line'}</Markdown>).unmount();
  render(<Markdown onQuoteClick={onQuoteClick}>{'> quoted line'}</Markdown>).unmount();
  assert.equal(parses.count, 2);
});
