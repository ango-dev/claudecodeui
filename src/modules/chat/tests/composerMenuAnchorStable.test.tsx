import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';

/**
 * The anchor is recomputed on the opening click, once the menu has mounted
 * and on every scroll in the window. While the trigger stays where it is,
 * none of those may hand the menu a new anchor: each one re-rendered the whole
 * menu, the first of them in the middle of its opening animation.
 */
describe('useComposerMenuAnchor', () => {
  const noop = () => {};

  function mountWithTrigger(rect: { left: number; top: number; width: number; height: number }) {
    const trigger = document.createElement('button');
    const current = { ...rect };
    trigger.getBoundingClientRect = () => ({
      ...current,
      right: current.left + current.width,
      bottom: current.top + current.height,
      x: current.left,
      y: current.top,
      toJSON: noop,
    });
    const hook = renderHook(({ isOpen }) => useComposerMenuAnchor(isOpen, noop), { initialProps: { isOpen: false } });
    hook.result.current.triggerRef.current = trigger;
    return { hook, moveTrigger: (top: number) => { current.top = top; } };
  }

  it('keeps the same anchor through mount and scrolls while the trigger has not moved', () => {
    const { hook } = mountWithTrigger({ left: 900, top: 700, width: 80, height: 32 });

    act(() => hook.result.current.updateAnchor());
    const opened = hook.result.current.anchor;
    expect(opened).toMatchObject({ bottom: window.innerHeight - 700 + 8, left: undefined });
    expect(opened?.right).toBeTypeOf('number');

    // Opening runs the effect, which measures again.
    hook.rerender({ isOpen: true });
    expect(hook.result.current.anchor).toBe(opened);

    act(() => {
      window.dispatchEvent(new Event('scroll'));
      window.dispatchEvent(new Event('scroll'));
    });
    expect(hook.result.current.anchor).toBe(opened);
  });

  it('moves the anchor when the trigger does', () => {
    const { hook, moveTrigger } = mountWithTrigger({ left: 40, top: 700, width: 80, height: 32 });
    act(() => hook.result.current.updateAnchor());
    hook.rerender({ isOpen: true });
    const opened = hook.result.current.anchor;
    expect(opened).toMatchObject({ left: 40, right: undefined });

    moveTrigger(600);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(hook.result.current.anchor).not.toBe(opened);
    expect(hook.result.current.anchor?.bottom).toBe(window.innerHeight - 600 + 8);
  });
});
