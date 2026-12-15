import { readFileSync } from 'node:fs';

import { fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SURFACE_ENTRANCE_MS } from '@/shared/constants';
import { Dialog, DialogContent } from '@/shared/ui';
import { deferPastSurfaceEntrance, markMotionSettled } from '@/shared/utils';

/**
 * What an opening menu, popover or dialog keeps out of its entrance: work it
 * sets off (deferPastSurfaceEntrance), a backdrop blur (`motion-glass`), and
 * a scroll lock on <body>. Each of these was main-thread or compositor work
 * in the frames where an iPad has to create and start the surface's layer.
 */
const css = readFileSync('src/index.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

describe('deferPastSurfaceEntrance', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('waits as long as a popover takes to grow in, which is the stylesheet’s --motion-base', () => {
    const motionBase = /--motion-base:\s*(\d+)ms/.exec(css)?.[1];
    expect(Number(motionBase)).toBe(SURFACE_ENTRANCE_MS);
    expect(css).toMatch(/\.motion-popover \{[^}]*motion-popover-in var\(--motion-base\)/);
  });

  it('runs the work once the entrance is over, and not if cancelled first', () => {
    vi.useFakeTimers();
    const work = vi.fn();
    deferPastSurfaceEntrance(work);
    vi.advanceTimersByTime(SURFACE_ENTRANCE_MS - 1);
    expect(work).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(work).toHaveBeenCalledTimes(1);

    const cancelled = vi.fn();
    const cancel = deferPastSurfaceEntrance(cancelled);
    cancel();
    vi.advanceTimersByTime(SURFACE_ENTRANCE_MS * 2);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it('does not wait where motion is reduced, since nothing grows in', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    const work = vi.fn();
    deferPastSurfaceEntrance(work);
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe('a frosted surface blurs only once it has landed', () => {
  it('has no backdrop filter until it is marked settled, nor while its copy fades out', () => {
    const rule = /\.motion-glass:not\(\[data-motion-settled\]\),\s*\[data-motion-exit\] \.motion-glass,\s*\.motion-glass\[data-motion-exit\] \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/-webkit-backdrop-filter:\s*none/);
    expect(rule).toMatch(/(^|[^-])backdrop-filter:\s*none/);
  });

  it('is marked when its own entrance ends, not when a child’s animation does', () => {
    const { getByTestId } = render(
      <div data-testid="surface" className="motion-dialog motion-glass" onAnimationEnd={markMotionSettled}>
        <span data-testid="child" />
      </div>,
    );
    fireEvent.animationEnd(getByTestId('child'));
    expect(getByTestId('surface').hasAttribute('data-motion-settled')).toBe(false);
    fireEvent.animationEnd(getByTestId('surface'));
    expect(getByTestId('surface').hasAttribute('data-motion-settled')).toBe(true);
  });
});

describe('Dialog', () => {
  it('leaves <body> alone on open: html and body never scroll, so there is nothing to lock', () => {
    document.body.style.overflow = '';
    render(
      <Dialog open onOpenChange={() => {}}>
        <DialogContent>content</DialogContent>
      </Dialog>,
    );
    expect(document.body.style.overflow).toBe('');
    expect(css).toMatch(/html, body \{[^}]*overflow: hidden/);
  });
});
