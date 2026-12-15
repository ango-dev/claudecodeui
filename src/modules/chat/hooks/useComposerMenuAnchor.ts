import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import type { ComposerMenuAnchor } from '@/shared/types';


const VIEWPORT_MARGIN = 8;
const MENU_GAP = 8;

/**
 * Positions a composer popover above its trigger, aligned to the trigger's
 * side of the window: right-aligned for a trigger on the right (the model
 * menu), left-aligned for one on the left (the permission menu). Right-aligned
 * on a phone, a menu from a trigger near the left edge ran off the screen,
 * since it cannot be narrower than its content.
 *
 * Anchoring with `bottom` rather than `top` lets the menu grow upward without
 * measuring itself first, so it never paints in the wrong spot for a frame.
 *
 * `flyoutRef` is a second surface that belongs to the menu but is rendered
 * beside it (the model menu's "More models"): a press in it is not a press
 * outside.
 */
export function useComposerMenuAnchor(
  isOpen: boolean,
  onClose: () => void,
  preferredWidth = 320,
  flyoutRef?: RefObject<HTMLElement | null>,
) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [anchor, setAnchor] = useState<ComposerMenuAnchor | null>(null);

  const updateAnchor = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) {
      return;
    }

    const bottom = window.innerHeight - rect.top + MENU_GAP;
    const maxHeight = Math.max(160, rect.top - MENU_GAP - VIEWPORT_MARGIN);
    const opensRightward = rect.left + rect.width / 2 < window.innerWidth / 2;
    const left = opensRightward ? Math.max(VIEWPORT_MARGIN, rect.left) : undefined;
    const right = opensRightward ? undefined : Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.right);
    const maxWidth = Math.min(preferredWidth, window.innerWidth - (left ?? right ?? 0) - VIEWPORT_MARGIN);
    // This runs on the opening click, again once the menu has mounted, and on
    // every scroll anywhere in the window (a streaming transcript, the menu's
    // own list). Keeping the same object while the trigger has not moved keeps
    // those from re-rendering the menu, least of all while it animates in.
    setAnchor((current) => (
      current
      && current.left === left
      && current.right === right
      && current.bottom === bottom
      && current.maxHeight === maxHeight
      && current.maxWidth === maxWidth
        ? current
        : { left, right, bottom, maxHeight, maxWidth }
    ));
  }, [preferredWidth]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !triggerRef.current?.contains(target)
        && !menuRef.current?.contains(target)
        && !flyoutRef?.current?.contains(target)
      ) {
        onClose();
      }
    };

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose();
      triggerRef.current?.focus();
    };

    // Scrolling anywhere (a streaming transcript scrolls on every token) and
    // resizing re-measure the trigger once per frame at most, in the frame's
    // own animation callback: measured in each event, the page was laid out
    // again for every one of them, the menu's opening frames included.
    let anchorFrame = 0;
    const scheduleAnchorUpdate = () => {
      if (anchorFrame) {
        return;
      }
      anchorFrame = window.requestAnimationFrame(() => {
        anchorFrame = 0;
        updateAnchor();
      });
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('resize', scheduleAnchorUpdate);
    window.addEventListener('scroll', scheduleAnchorUpdate, true);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    updateAnchor();

    return () => {
      window.cancelAnimationFrame(anchorFrame);
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('resize', scheduleAnchorUpdate);
      window.removeEventListener('scroll', scheduleAnchorUpdate, true);
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, [isOpen, onClose, updateAnchor, flyoutRef]);

  return { triggerRef, menuRef, anchor, updateAnchor };
}
