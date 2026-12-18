import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/shared/ui/Collapsible';
import { DisclosureBody } from '@/shared/ui/DisclosureBody';

/** jsdom runs no animations; having the API is what tells the primitive that this DOM does. */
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

/** Counts renders of the body's content, to prove the motion's own state does not re-render it. */
const rowRendered = vi.fn();
function Row({ label }: { label: string }) {
  rowRendered();
  return <p>{label}</p>;
}

function Body({ open, animate, keepMounted }: { open: boolean; animate?: boolean; keepMounted?: boolean }) {
  return (
    <section data-testid="host">
      <DisclosureBody open={open} animate={animate} keepMounted={keepMounted} data-testid="body">
        <Row label="first" />
        <Row label="second" />
      </DisclosureBody>
    </section>
  );
}

const body = () => screen.queryByTestId('body');
const host = () => screen.getByTestId('host');
/** Closed and not kept mounted: an empty, hidden placeholder that a glide can measure from. */
const isClosedPlaceholder = (element: HTMLElement | null) => Boolean(element?.hidden && element.childElementCount === 0);

beforeEach(() => {
  rowRendered.mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('DisclosureBody', () => {
  it('does not animate a body that mounts open', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    render(<Body open />);

    expect(body()?.classList.contains('motion-disclosure')).toBe(true);
    expect(body()?.hasAttribute('data-motion-entering')).toBe(false);
    expect(body()?.hidden).toBe(false);
  });

  it('marks the rows of a body the user opens as entering, for the length of the entrance only', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    const view = render(<Body open={false} />);
    expect(isClosedPlaceholder(body())).toBe(true);

    view.rerender(<Body open />);
    expect(body()?.classList.contains('motion-disclosure')).toBe(true);
    expect(body()?.hasAttribute('data-motion-entering')).toBe(true);
    expect(body()?.textContent).toBe('firstsecond');
    const rendersWhenOpened = rowRendered.mock.calls.length;

    act(() => { vi.advanceTimersByTime(500); });
    expect(body()?.hasAttribute('data-motion-entering')).toBe(false);
    // Settling re-renders the body alone: its rows are the same elements.
    expect(rowRendered).toHaveBeenCalledTimes(rendersWhenOpened);
  });

  it('holds a body the user closes in place, inert, until its own exit animation ends', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    const view = render(<Body open />);

    view.rerender(<Body open={false} />);
    const leaving = body();
    expect(leaving?.hidden).toBe(false);
    expect(leaving?.classList.contains('motion-disclosure')).toBe(true);
    expect(leaving?.hasAttribute('data-motion-exit')).toBe(true);
    expect(leaving?.getAttribute('aria-hidden')).toBe('true');
    expect(leaving?.hasAttribute('inert')).toBe(true);

    // A row's animation ending is not the body's.
    fireEvent.animationEnd(leaving!.querySelector('p')!);
    expect(body()?.hidden).toBe(false);

    fireEvent.animationEnd(leaving!);
    expect(isClosedPlaceholder(body())).toBe(true);
    expect(host().children).toHaveLength(1);
  });

  it('lets a body whose exit never reports its end go after a timeout', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    const view = render(<Body open />);

    view.rerender(<Body open={false} />);
    expect(body()?.hidden).toBe(false);
    act(() => { vi.advanceTimersByTime(400); });
    expect(isClosedPlaceholder(body())).toBe(true);
  });

  it('ends in the state of the last toggle when toggled again mid-animation', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    const view = render(<Body open={false} />);

    // Open, close and open again faster than any animation runs.
    view.rerender(<Body open />);
    view.rerender(<Body open={false} />);
    expect(body()?.hasAttribute('data-motion-exit')).toBe(true);
    view.rerender(<Body open />);

    // One body, live again: entering, not leaving.
    expect(host().children).toHaveLength(1);
    expect(body()?.hasAttribute('data-motion-exit')).toBe(false);
    expect(body()?.hasAttribute('inert')).toBe(false);
    expect(body()?.hasAttribute('aria-hidden')).toBe(false);
    expect(body()?.hasAttribute('data-motion-entering')).toBe(true);

    act(() => { vi.advanceTimersByTime(1000); });
    expect(host().children).toHaveLength(1);
    expect(body()?.hasAttribute('data-motion-entering')).toBe(false);

    // And closed for good when the last toggle closes it.
    view.rerender(<Body open={false} />);
    view.rerender(<Body open />);
    view.rerender(<Body open={false} />);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(isClosedPlaceholder(body())).toBe(true);
  });

  it('plays nothing under reduced motion', () => {
    pretendAnimationsRun();
    preferReducedMotion(true);
    const view = render(<Body open={false} />);

    view.rerender(<Body open />);
    expect(body()?.hasAttribute('data-motion-entering')).toBe(false);

    view.rerender(<Body open={false} />);
    expect(isClosedPlaceholder(body())).toBe(true);
  });

  it('plays nothing where no animations run', () => {
    preferReducedMotion(false);
    const view = render(<Body open={false} />);

    view.rerender(<Body open />);
    expect(body()?.hasAttribute('data-motion-entering')).toBe(false);
    view.rerender(<Body open={false} />);
    expect(isClosedPlaceholder(body())).toBe(true);
  });

  it('keeps a change the app makes by itself still', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    const view = render(<Body open={false} animate={false} />);

    view.rerender(<Body open animate={false} />);
    expect(body()?.hasAttribute('data-motion-entering')).toBe(false);
    view.rerender(<Body open={false} animate={false} />);
    expect(isClosedPlaceholder(body())).toBe(true);
  });

  it('hides a kept-mounted body only once its exit has played', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    const view = render(<Body open={false} keepMounted />);
    expect(body()?.hidden).toBe(true);
    const mountedRow = body()!.querySelector('p');

    view.rerender(<Body open keepMounted />);
    expect(body()?.hidden).toBe(false);
    expect(body()?.hasAttribute('data-motion-entering')).toBe(true);

    view.rerender(<Body open={false} keepMounted />);
    expect(body()?.hidden).toBe(false);
    expect(body()?.hasAttribute('data-motion-exit')).toBe(true);
    fireEvent.animationEnd(body()!);
    expect(body()?.hidden).toBe(true);
    expect(body()?.hasAttribute('data-motion-exit')).toBe(false);
    // The same rows throughout: closing never unmounted them.
    expect(body()!.querySelector('p')).toBe(mountedRow);
  });

  it('plays the entrance on mount only when told to appear', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    render(<DisclosureBody open appear data-testid="body">row</DisclosureBody>);

    expect(body()?.hasAttribute('data-motion-entering')).toBe(true);
  });
});

describe('Collapsible', () => {
  function Section({ open, onOpenChange }: { open?: boolean; onOpenChange?: (open: boolean) => void }) {
    return (
      <Collapsible open={open} onOpenChange={onOpenChange}>
        <CollapsibleTrigger>Toggle</CollapsibleTrigger>
        <CollapsibleContent data-testid="body">Details</CollapsibleContent>
      </Collapsible>
    );
  }

  it('animates a change made with its trigger', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    render(<Section />);

    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }));
    expect(body()?.hasAttribute('data-motion-entering')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }));
    expect(body()?.hasAttribute('data-motion-exit')).toBe(true);
    fireEvent.animationEnd(body()!);
    expect(body()?.hidden).toBe(true);
  });

  it('keeps a change its owner makes still, like a thinking block opening as it streams', () => {
    pretendAnimationsRun();
    preferReducedMotion(false);
    const view = render(<Section open={false} />);

    view.rerender(<Section open />);
    expect(body()?.hidden).toBe(false);
    expect(body()?.hasAttribute('data-motion-entering')).toBe(false);

    view.rerender(<Section open={false} />);
    expect(body()?.hidden).toBe(true);
    expect(body()?.hasAttribute('data-motion-exit')).toBe(false);
  });

  it('never animates its height', () => {
    render(<Section />);
    // The old body grew by grid-template-rows, laying out the page every frame.
    expect(body()?.className).not.toMatch(/grid|transition/);
  });
});
