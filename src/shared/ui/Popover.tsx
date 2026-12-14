import * as React from 'react';

import { cn } from '@/shared/utils';
import { useExitMotion } from '@/shared/hooks/useExitMotion';

type PopoverSurfaceProps = React.HTMLAttributes<HTMLDivElement> & {
  /** The side of its anchor the surface sits on. */
  side: 'top' | 'bottom' | 'left' | 'right';
  /** The edge it shares with the anchor; a context menu shares its pointer's corner (`start`). */
  align?: 'start' | 'center' | 'end';
  /**
   * Off for a list that closes as a side effect of typing (the slash-command
   * and mention lists): it disappears at once, so no keystroke pays for a
   * copy of a long list. Such a list still grows in.
   */
  animatesOut?: boolean;
};

/**
 * The animated shell of every anchored surface that positions itself: it grows
 * out of the corner nearest its anchor and shrinks back on close (see
 * `.motion-popover` in src/index.css). Layout, role and positioning stay with
 * the caller; the surface must be `fixed` or `absolute`.
 *
 * Used by the chat module (composer menus, slash-command and mention lists,
 * the copy and quote menus), by the file-tree, git-panel, task-master and
 * project-creation-wizard modules for their dropdowns and context menus, and
 * by the shared ActionMenu.
 */
export const PopoverSurface = React.forwardRef<HTMLDivElement, PopoverSurfaceProps>(
  ({ side, align = 'center', animatesOut = true, className, ...props }, ref) => {
    const exitRef = useExitMotion<HTMLDivElement>(ref);
    return (
      <div
        ref={animatesOut ? exitRef : ref}
        data-side={side}
        data-align={align}
        className={cn('motion-popover', className)}
        {...props}
      />
    );
  },
);
PopoverSurface.displayName = 'PopoverSurface';
