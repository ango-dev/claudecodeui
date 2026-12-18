import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, render, screen } from '@testing-library/react';

import { DisclosureBody } from '@/shared/ui/DisclosureBody';

/**
 * The glide of DisclosureBody, in a transcript-shaped page: a scrolling pane,
 * the transcript in it, a row above the disclosure and two below. jsdom lays
 * nothing out, so the page is laid out here (`rectOf`) from whether the body
 * is shown; the scroller is 500px tall, the body 200px.
 */
const BODY_HEIGHT = 200;

function Page({ open, rows = 2 }: { open: boolean; rows?: number }) {
  return (
    <div data-testid="scroller" style={{ overflowY: 'auto' }}>
      <div data-testid="flow">
        <div data-testid="row-above">Above</div>
        <div data-testid="group">
          <button type="button" data-testid="header">Ran 2 commands</button>
          <DisclosureBody open={open} data-testid="body" className="rows">
            <p>first</p>
            <p>second</p>
          </DisclosureBody>
        </div>
        {Array.from({ length: rows }, (_, index) => <div key={index} data-testid={`row-below-${index}`}>Below {index}</div>)}
      </div>
    </div>
  );
}

const byTestId = (id: string) => screen.getByTestId(id);
const body = () => byTestId('body');
const copies = () => document.querySelectorAll<HTMLElement>('[data-disclosure-copy]');

function rect(top: number, height: number, width = 300): DOMRect {
  return { top, bottom: top + height, left: 0, right: width, width, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

/** The page's layout as it stands: rows 40px, the header 40px, the body 200px while shown. */
function rectOf(element: Element): DOMRect {
  const isShown = !body().hidden;
  const testId = element.getAttribute('data-testid');
  if (element.hasAttribute('data-disclosure-copy') || element.parentElement?.hasAttribute('data-disclosure-copy')) {
    return rect(80, BODY_HEIGHT);
  }
  if (element === body() || element.parentElement === body()) {
    return isShown ? rect(80, BODY_HEIGHT) : rect(0, 0, 0);
  }
  const groupHeight = 40 + (isShown ? BODY_HEIGHT : 0);
  const below = testId?.match(/^row-below-(\d+)$/);
  switch (true) {
    case testId === 'scroller': return rect(0, 500);
    case testId === 'row-above': return rect(0, 40);
    case testId === 'group': return rect(40, groupHeight);
    case testId === 'header': return rect(40, 40);
    case Boolean(below): return rect(40 + groupHeight + Number(below![1]) * 40, 40);
    default: return rect(0, 0, 0);
  }
}

type FakeAnimation = {
  element: Element;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  cancel: ReturnType<typeof vi.fn>;
  finished: Promise<unknown>;
  end: () => void;
};
let animations: FakeAnimation[] = [];
let resizeCallbacks: Array<() => void> = [];

/** The frame after the commit: the glide reads the new layout and starts. */
function nextFrame() {
  act(() => {
    resizeCallbacks.splice(0).forEach((callback) => callback());
  });
}
async function endAnimations() {
  await act(async () => {
    animations.forEach((animation) => animation.end());
    for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
  });
}
const animationsOf = (element: Element) => animations.filter((animation) => animation.element === element);
const translates = (element: Element) => animationsOf(element)
  .filter((animation) => animation.keyframes[0].translate !== undefined)
  .map((animation) => animation.keyframes.map((keyframe) => keyframe.translate));

beforeEach(() => {
  animations = [];
  resizeCallbacks = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value(this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      let end = () => undefined as void;
      let fail = () => undefined as void;
      const finished = new Promise((resolve, reject) => {
        end = () => resolve(undefined);
        fail = () => reject(new Error('cancelled'));
      });
      finished.catch(() => undefined);
      const animation: FakeAnimation = { element: this, keyframes, options, cancel: vi.fn(() => fail()), finished, end };
      animations.push(animation);
      return animation;
    },
  });
  vi.stubGlobal('ResizeObserver', class {
    private readonly callback: () => void;
    constructor(callback: () => void) { this.callback = callback; }
    observe() { resizeCallbacks.push(this.callback); }
    disconnect() { resizeCallbacks = resizeCallbacks.filter((callback) => callback !== this.callback); }
    unobserve() {}
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return rectOf(this);
  });
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }) as MediaQueryList);
});

afterEach(() => {
  delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
  delete (HTMLElement.prototype as { animate?: unknown }).animate;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('DisclosureBody gliding', () => {
  it('closes at once and glides the rows below up from where they were, over a fading copy', async () => {
    const view = render(<Page open />);
    view.rerender(<Page open={false} />);

    // The height goes in the commit; the rows stay mounted until the glide is over.
    expect(body().hidden).toBe(true);
    expect(body().textContent).toBe('firstsecond');
    expect(body().hasAttribute('data-motion-exit')).toBe(false);
    expect(byTestId('scroller').style.overflowAnchor).toBe('none');

    const [copy] = copies();
    expect(copy.getAttribute('aria-hidden')).toBe('true');
    expect(copy.hasAttribute('inert')).toBe(true);
    expect(copy.hasAttribute('data-testid')).toBe(false);
    expect(copy.previousElementSibling).toBe(body());

    nextFrame();
    expect(translates(byTestId('row-below-0'))).toEqual([['0px 200px', '0px 0px']]);
    expect(translates(byTestId('row-below-1'))).toEqual([['0px 200px', '0px 0px']]);
    // What is above did not move, so it is left alone.
    expect(animationsOf(byTestId('row-above'))).toHaveLength(0);
    expect(animationsOf(byTestId('header'))).toHaveLength(0);
    // The copy's bottom edge rises with the rows while its content stays under the header.
    expect(translates(copy)).toEqual([['0px 0px', '0px -200px']]);
    expect(translates(copy.firstElementChild!)).toEqual([['0px 0px', '0px 196px']]);
    expect(animationsOf(copy).some((animation) => animation.keyframes[1].opacity === 0)).toBe(true);
    // Compositor-only: nothing but translate and opacity is animated.
    for (const animation of animations) {
      for (const keyframe of animation.keyframes) {
        expect(Object.keys(keyframe).every((key) => ['translate', 'opacity', 'offset'].includes(key))).toBe(true);
      }
    }

    await endAnimations();
    expect(copies()).toHaveLength(0);
    expect(byTestId('scroller').style.overflowAnchor).toBe('');

    act(() => { vi.advanceTimersByTime(500); });
    expect(body().hidden).toBe(true);
    expect(body().childElementCount).toBe(0);
  });

  it('opens at once and reveals the body as the rows below glide down off it', async () => {
    const view = render(<Page open={false} />);
    view.rerender(<Page open />);

    expect(body().hidden).toBe(false);
    // The fallback stagger does not also play.
    expect(body().hasAttribute('data-motion-entering')).toBe(false);
    nextFrame();

    expect(translates(byTestId('row-below-0'))).toEqual([['0px -200px', '0px 0px']]);
    // The body is a window riding down with the rows, its content holding still in it.
    expect(body().style.overflow).toBe('clip');
    expect(translates(body())).toEqual([['0px -200px', '0px 0px']]);
    const content = body().firstElementChild!;
    expect(content.className).toBe('rows');
    expect(translates(content)).toEqual([['0px 194px', '0px 0px']]);
    expect(copies()).toHaveLength(0);

    await endAnimations();
    expect(body().style.overflow).toBe('');
    expect(byTestId('scroller').style.overflowAnchor).toBe('');
  });

  it('stops where things are going when a row arrives mid-glide', async () => {
    const view = render(<Page open />);
    view.rerender(<Page open={false} />);
    nextFrame();
    expect(animations.length).toBeGreaterThan(0);

    // A streamed reply adds a row to the transcript.
    view.rerender(<Page open={false} rows={3} />);
    await act(async () => { await Promise.resolve(); });

    expect(animations.every((animation) => animation.cancel.mock.calls.length > 0)).toBe(true);
    expect(copies()).toHaveLength(0);
    expect(byTestId('scroller').style.overflowAnchor).toBe('');
  });

  it('starts a toggle made mid-glide from where the last one had got to', async () => {
    const view = render(<Page open />);
    view.rerender(<Page open={false} />);
    nextFrame();
    const closing = [...animations];

    view.rerender(<Page open />);
    expect(closing.every((animation) => animation.cancel.mock.calls.length > 0)).toBe(true);
    expect(copies()).toHaveLength(0);
    expect(body().hidden).toBe(false);
    // The same rows, never unmounted in between.
    expect(body().textContent).toBe('firstsecond');
    nextFrame();
    expect(translates(byTestId('row-below-0')).at(-1)).toEqual(['0px -200px', '0px 0px']);

    await endAnimations();
    expect(byTestId('scroller').style.overflowAnchor).toBe('');
  });

  it('gives up without moving anything if the frame never comes', () => {
    const view = render(<Page open />);
    view.rerender(<Page open={false} />);
    act(() => { vi.advanceTimersByTime(300); });

    nextFrame();
    expect(animations).toHaveLength(0);
    expect(copies()).toHaveLength(0);
    expect(byTestId('scroller').style.overflowAnchor).toBe('');
  });

  it('does not glide a change the app makes by itself, or under reduced motion', () => {
    function Section({ open, animate }: { open: boolean; animate: boolean }) {
      return (
        <div data-testid="scroller" style={{ overflowY: 'auto' }}>
          <div data-testid="flow">
            <DisclosureBody open={open} animate={animate} data-testid="body">row</DisclosureBody>
            <div data-testid="row-below-0">Below</div>
          </div>
        </div>
      );
    }
    const view = render(<Section open={false} animate={false} />);
    view.rerender(<Section open animate={false} />);
    nextFrame();
    expect(animations).toHaveLength(0);

    vi.mocked(window.matchMedia).mockImplementation((query: string) => ({
      matches: query.includes('reduce'),
      media: query,
    }) as MediaQueryList);
    view.rerender(<Section open={false} animate />);
    nextFrame();
    expect(animations).toHaveLength(0);
    expect(body().hidden).toBe(true);
    expect(copies()).toHaveLength(0);
  });
});
