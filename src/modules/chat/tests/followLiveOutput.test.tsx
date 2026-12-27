import assert from 'node:assert/strict';

import { useRef } from 'react';
import { fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useFollowLiveOutput } from '@/modules/chat/hooks/useFollowLiveOutput';

/**
 * The transcript is put back at the bottom many times a second while a reply
 * is written. A reader who moves up, however slowly, must get away from that,
 * and one who comes back down must be followed again.
 */

let height = 1000;
const VIEW = 400;

function Transcript() {
  const container = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useFollowLiveOutput(container, content, true);
  return <div ref={container} data-testid="pane"><div ref={content} /></div>;
}

beforeEach(() => {
  height = 1000;
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => VIEW);
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const openAtBottom = () => {
  const pane = render(<Transcript />).getByTestId('pane');
  pane.scrollTop = height - VIEW;
  fireEvent.scroll(pane);
  const scrollTo = (top: number) => {
    pane.scrollTop = top;
    fireEvent.scroll(pane);
  };
  /** A line of the reply arrives; the observer runs right after. */
  const grow = async () => {
    height += 24;
    pane.firstElementChild!.append('text');
    await Promise.resolve();
    // jsdom does not clamp scrollTop to the last screen, as a browser does.
    if (pane.scrollTop === height) scrollTo(height - VIEW);
  };
  return { pane, scrollTo, grow };
};
const distance = (pane: HTMLElement) => height - pane.scrollTop - VIEW;

test('a reader at the bottom is kept there', async () => {
  const { pane, grow } = openAtBottom();
  await grow();
  await grow();
  assert.equal(distance(pane), 0);
});

test('a slow move up gets away from a reply being written', async () => {
  const { pane, scrollTo, grow } = openAtBottom();
  await grow();
  scrollTo(pane.scrollTop - 6);
  const { scrollTop } = pane;
  await grow();
  await grow();
  assert.equal(pane.scrollTop, scrollTop);
});

test('coming back down near the bottom resumes it', async () => {
  const { pane, scrollTo, grow } = openAtBottom();
  scrollTo(pane.scrollTop - 200);
  await grow();
  scrollTo(height - VIEW - 20);
  await grow();
  assert.equal(distance(pane), 0);
});
