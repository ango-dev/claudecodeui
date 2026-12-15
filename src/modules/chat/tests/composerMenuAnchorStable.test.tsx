import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';

/**
 * The anchor is recomputed on the opening click, once the menu has mounted
 * and in the next frame after scrolls or resizes in the window, once per frame
 * however many arrive. While the trigger stays where it is,
 * none of those may hand the menu a new anchor: each one re-rendered the whole
 * menu, the first of them in the middle of its opening animation.
 */
describe('useComposerMenuAnchor', () => {
  const noop = () => {};
  // Lets the frame that a scroll or resize scheduled run.
  const nextFrame = () => new Promise<void>((resolve) => { window.requestAnimationFrame(() => resolve()); });

  function mountWithTrigger(rect: { left: number; top: number; width: number; height: number }) {
    const trigger = document.createElement('button');
    const current = { ...rect };
    const measurements = { count: 0 };
    trigger.getBoundingClientRect = () => {
      measurements.count += 1;
      return {
        ...current,
        right: current.left + current.width,
        bottom: current.top + current.height,
        x: current.left,
        y: current.top,
        toJSON: noop,
      };
    };
    const hook = renderHook(({ isOpen }) => useComposerMenuAnchor(isOpen, noop), { initialProps: { isOpen: false } });
    hook.result.current.triggerRef.current = trigger;
    return { hook, measurements, moveTrigger: (top: number) => { current.top = top; } };
  }

  it('keeps the same anchor through mount and scrolls while the trigger has not moved', async () => {
    const { hook } = mountWithTrigger({ left: 900, top: 700, width: 80, height: 32 });

    act(() => hook.result.current.updateAnchor());
    const opened = hook.result.current.anchor;
    expect(opened).toMatchObject({ bottom: window.innerHeight - 700 + 8, left: undefined });
    expect(opened?.right).toBeTypeOf('number');

    // Opening runs the effect, which measures again.
    hook.rerender({ isOpen: true });
    expect(hook.result.current.anchor).toBe(opened);

    await act(async () => {
      window.dispatchEvent(new Event('scroll'));
      window.dispatchEvent(new Event('scroll'));
      await nextFrame();
    });
    expect(hook.result.current.anchor).toBe(opened);
  });

  it('measures the trigger once per frame however many scroll events arrive', async () => {
    const { hook, measurements } = mountWithTrigger({ left: 900, top: 700, width: 80, height: 32 });
    act(() => hook.result.current.updateAnchor());
    hook.rerender({ isOpen: true });
    const afterOpening = measurements.count;

    // A streaming transcript scrolls on every token; none of these may lay the page out.
    act(() => {
      for (let index = 0; index < 20; index += 1) {
        window.dispatchEvent(new Event('scroll'));
      }
    });
    expect(measurements.count).toBe(afterOpening);

    await act(nextFrame);
    expect(measurements.count).toBe(afterOpening + 1);
  });

  it('moves the anchor when the trigger does', async () => {
    const { hook, moveTrigger } = mountWithTrigger({ left: 40, top: 700, width: 80, height: 32 });
    act(() => hook.result.current.updateAnchor());
    hook.rerender({ isOpen: true });
    const opened = hook.result.current.anchor;
    expect(opened).toMatchObject({ left: 40, right: undefined });

    moveTrigger(600);
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await nextFrame();
    });
    expect(hook.result.current.anchor).not.toBe(opened);
    expect(hook.result.current.anchor?.bottom).toBe(window.innerHeight - 600 + 8);
  });
});
