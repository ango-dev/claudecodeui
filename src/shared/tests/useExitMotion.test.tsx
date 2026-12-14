import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react';

import { useExitMotion } from '@/shared/hooks/useExitMotion';

function Surface({ open, className = 'motion-popover' }: { open: boolean; className?: string }) {
  const exitRef = useExitMotion<HTMLDivElement>();
  return (
    <div data-host="">
      {open && (
        <div ref={exitRef} id="menu" role="menu" data-escape-layer="" className={className} style={{ position: 'fixed' }}>
          <button type="button" role="menuitem">Rename</button>
        </div>
      )}
    </div>
  );
}

/** jsdom runs no animations; having the API is what tells the hook that this DOM does. */
function pretendAnimationsRun() {
  Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
}

/** The hook's clock: a surface must have been open for a moment to get an exit. */
let now = 0;

const flushMicrotasks = () => act(async () => { await Promise.resolve(); });

/** Opens the surface, lets it settle, then closes it. */
async function openThenClose(props: { className?: string } = {}, openForMs = 1000) {
  const view = render(<Surface open {...props} />);
  now += openForMs;
  view.rerender(<Surface open={false} {...props} />);
  await flushMicrotasks();
  return view;
}

beforeEach(() => {
  now = 5000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
});

afterEach(() => {
  delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
  vi.restoreAllMocks();
});

describe('useExitMotion', () => {
  it('unmounts the surface at once and leaves an inert copy until its exit animation ends', async () => {
    pretendAnimationsRun();
    const view = render(<Surface open />);
    now += 1000;
    view.rerender(<Surface open={false} />);

    // The real surface is gone in the same commit: nothing waits for the exit.
    expect(view.container.querySelector('#menu')).toBeNull();
    await flushMicrotasks();

    const ghost = view.container.querySelector('[data-motion-exit]');
    expect(ghost).not.toBeNull();
    expect(ghost?.parentElement?.hasAttribute('data-host')).toBe(true);
    expect(ghost?.getAttribute('aria-hidden')).toBe('true');
    expect(ghost?.hasAttribute('inert')).toBe(true);
    // Nothing a script, an Escape handler or a screen reader would count as a live menu.
    expect(view.container.querySelector('[role], [id], [data-escape-layer]')).toBeNull();
    expect(ghost?.textContent).toBe('Rename');

    // An animation ending inside the copy is not the copy's own.
    fireEvent.animationEnd(ghost!.querySelector('button')!);
    expect(view.container.querySelector('[data-motion-exit]')).not.toBeNull();
    fireEvent.animationEnd(ghost!);
    expect(view.container.querySelector('[data-motion-exit]')).toBeNull();
  });

  it('removes a copy whose animation never reports its end', async () => {
    pretendAnimationsRun();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const view = await openThenClose();
      expect(view.container.querySelector('[data-motion-exit]')).not.toBeNull();
      vi.advanceTimersByTime(500);
      expect(view.container.querySelector('[data-motion-exit]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing where no animations run', async () => {
    const view = await openThenClose();
    expect(view.container.querySelector('[data-motion-exit]')).toBeNull();
  });

  it('skips the exit under reduced motion', async () => {
    pretendAnimationsRun();
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }));
    const view = await openThenClose();
    expect(view.container.querySelector('[data-motion-exit]')).toBeNull();
  });

  it('skips a surface that carries no exit class when it closes', async () => {
    pretendAnimationsRun();
    const view = await openThenClose({ className: 'docked-panel' });
    expect(view.container.querySelector('[data-motion-exit]')).toBeNull();
  });

  it('skips a surface closed while it is still arriving', async () => {
    pretendAnimationsRun();
    const view = await openThenClose({}, 60);
    expect(view.container.querySelector('[data-motion-exit]')).toBeNull();
  });

  it('skips the exit when the surface goes away together with its parent', async () => {
    pretendAnimationsRun();
    const view = render(<Surface open />);
    now += 1000;
    view.unmount();
    await flushMicrotasks();
    expect(document.querySelector('[data-motion-exit]')).toBeNull();
  });
});
