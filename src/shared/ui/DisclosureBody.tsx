import { forwardRef, useEffect, useState } from 'react';
import type { AnimationEvent, HTMLAttributes } from 'react';

import { canPlayMotion, cn } from '@/shared/utils';

type DisclosureBodyProps = {
  /** Whether the body is open. */
  open: boolean;
  /**
   * Whether the change of `open` in this render is the user's own toggle,
   * and so plays the motion. False for a change the app makes by itself (a
   * thinking block opening as it streams, a command's output opening as it
   * arrives), which stays instant.
   */
  animate?: boolean;
  /**
   * Keep the children mounted, hidden, while closed instead of unmounting
   * them. For bodies whose content holds state worth keeping across a close.
   */
  keepMounted?: boolean;
  /**
   * Play the entrance on mount too. For a body the user's action mounts
   * already open, such as the next batch a "show more" step reveals.
   */
  appear?: boolean;
} & HTMLAttributes<HTMLDivElement>;

/**
 * What the body is doing besides being shown: arriving after a toggle,
 * leaving after one, or neither. Unless it is told to `appear`, it is `still`
 * on the render that mounts it, so a body that starts open (an export, a
 * defaultOpen section, a row remounted while scrolling) does not animate.
 */
type DisclosurePhase = 'still' | 'entering' | 'leaving';

/**
 * How long a body stays marked as entering: the rows' entrance, which lasts
 * `--motion-base` (later rows start later but land with the first), with
 * room to spare. Clearing
 * the mark mid-entrance would cut the rows' animation short; leaving it on a
 * little longer only means a row streamed in meanwhile arrives with motion too.
 */
const DISCLOSURE_ENTRANCE_MS = 480;

/**
 * Never hold a closed body longer than this, whatever its exit animation
 * reports (`--motion-exit` with room to spare); as in useExitMotion.
 */
const DISCLOSURE_EXIT_TIMEOUT_MS = 400;

/**
 * The body of an in-flow disclosure: what a header's chevron reveals under it.
 *
 * It takes its height in one step and lets its rows fade and slide in; on a
 * close it stays in place, inert, while it fades out, and only then goes. See
 * "Disclosures in the flow" in src/index.css for why the height itself is not
 * animated. Only a change of `open` after mount, marked `animate`, moves, and
 * nothing does under reduced motion or where no animations run.
 *
 * Its own state changes re-render only this component: the children it was
 * given are the same elements, so React does not render them again.
 *
 * Used by the shared Collapsible (and so every CollapsibleContent) and by the
 * chat module's transcript disclosures that keep their own open state: the
 * grouped tool calls, a command's output, a tool error, agent and workflow
 * cards, memory citations and answered questions.
 */
export const DisclosureBody = forwardRef<HTMLDivElement, DisclosureBodyProps>(({
  open,
  animate = true,
  keepMounted = false,
  appear = false,
  className,
  children,
  onAnimationEnd,
  ...props
}, ref) => {
  // The motion the body is playing; see DisclosurePhase. State rather than a
  // DOM attribute because a leaving body has to stay rendered by React.
  const [phase, setPhase] = useState<DisclosurePhase>(() => (appear && open && canPlayMotion() ? 'entering' : 'still'));
  // `open` as of the last render, so a change is seen in the render it
  // arrives in (adjusting state during render) and the body never shows a
  // frame in its new state before its motion starts.
  const [previousOpen, setPreviousOpen] = useState(open);

  if (open !== previousOpen) {
    setPreviousOpen(open);
    setPhase(animate && canPlayMotion() ? (open ? 'entering' : 'leaving') : 'still');
  }

  useEffect(() => {
    if (phase === 'still') {
      return undefined;
    }
    const timer = window.setTimeout(
      () => setPhase('still'),
      phase === 'entering' ? DISCLOSURE_ENTRANCE_MS : DISCLOSURE_EXIT_TIMEOUT_MS,
    );
    return () => window.clearTimeout(timer);
  }, [phase]);

  const isLeaving = phase === 'leaving';
  const isShown = open || isLeaving;
  if (!isShown && !keepMounted) {
    return null;
  }

  const handleAnimationEnd = (event: AnimationEvent<HTMLDivElement>) => {
    // The rows' entrances bubble here too; only the body's own exit ends it.
    if (isLeaving && event.target === event.currentTarget) {
      setPhase('still');
    }
    onAnimationEnd?.(event);
  };

  return (
    <div
      {...props}
      ref={ref}
      className={cn('motion-disclosure', className)}
      hidden={!isShown || undefined}
      data-motion-entering={phase === 'entering' ? '' : undefined}
      data-motion-exit={isLeaving ? '' : undefined}
      // A leaving body is already closed: nothing in it is reachable.
      aria-hidden={isLeaving || undefined}
      {...(isLeaving ? { inert: '' } : {})}
      onAnimationEnd={handleAnimationEnd}
    >
      {children}
    </div>
  );
});
DisclosureBody.displayName = 'DisclosureBody';
