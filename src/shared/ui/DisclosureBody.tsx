import { Component, forwardRef, useCallback, useEffect, useRef, useState } from 'react';
import type { AnimationEvent, HTMLAttributes, MutableRefObject, RefObject } from 'react';

import { canPlayMotion, cn, makeLifelessCopy } from '@/shared/utils';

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
 * What the body is doing besides being shown. Unless it is told to `appear`,
 * it is `still` on the render that mounts it, so a body that starts open (an
 * export, a defaultOpen section, a row remounted while scrolling) does not
 * animate.
 *
 * - `gliding-in` / `gliding-out`: the user toggled it and the page can glide
 *   (see "Disclosures in the flow" in src/index.css). The body takes or gives
 *   up its height at once, and DisclosureGlide moves what is around it from
 *   where it was. A body gliding out is already hidden; its children stay
 *   mounted until the glide is over, so unmounting them waits too.
 * - `entering` / `leaving`: the same toggle where nothing can glide (no Web
 *   Animations): its rows fade in, or it fades out in place and only then goes.
 */
type DisclosurePhase = 'still' | 'entering' | 'leaving' | 'gliding-in' | 'gliding-out';

/**
 * How long a body stays marked as entering or gliding: the longest of those
 * motions (`--motion-slow`) with room to spare. Clearing the mark early would
 * cut a fallback entrance short, or unmount a closed body's rows while the
 * page still glides; leaving it on a little longer costs nothing.
 */
const DISCLOSURE_MOTION_MS = 480;

/**
 * Never hold a closed body longer than this, whatever its exit animation
 * reports (`--motion-exit` with room to spare); as in useExitMotion.
 */
const DISCLOSURE_EXIT_TIMEOUT_MS = 400;

/**
 * Whether this page can glide: Web Animations, to move rows on the
 * compositor from where they were, and ResizeObserver, to start them in the
 * frame the new layout is painted in.
 */
function canGlide(): boolean {
  return typeof HTMLElement !== 'undefined'
    && typeof HTMLElement.prototype.animate === 'function'
    && typeof ResizeObserver === 'function';
}

/**
 * The body of an in-flow disclosure: what a header's chevron reveals under it.
 *
 * On a toggle the body takes or gives up its height in one step, and the
 * content after it on screen glides from where it was to where it now is, by
 * `translate` alone, so the compositor plays it (DisclosureGlide). Opening,
 * the body is revealed under the rows that slide down off it; closing, a copy
 * of it stays where it was, fading, and the rows below slide up over it. See
 * "Disclosures in the flow" in src/index.css for why the height itself is not
 * animated. Only a change of `open` after mount, marked `animate`, moves, and
 * nothing does under reduced motion or where no animations run.
 *
 * The body renders as an outer element, which carries the props, the ref and
 * `hidden` and stays in the page while closed (an empty placeholder unless
 * `keepMounted`), and an inner one with `className` and the children. The
 * outer one is where a glide measures from and what clips an opening body.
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
}, forwardedRef) => {
  // The motion the body is playing; see DisclosurePhase. State rather than a
  // DOM attribute because it decides what React renders: a body fading out
  // stays shown, and one gliding out keeps its rows mounted.
  const [phase, setPhase] = useState<DisclosurePhase>(() => (appear && open && canPlayMotion() ? 'entering' : 'still'));
  // `open` as of the last render, so a change is seen in the render it
  // arrives in (adjusting state during render) and the body never shows a
  // frame in its new state before its motion starts.
  const [previousOpen, setPreviousOpen] = useState(open);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  if (open !== previousOpen) {
    setPreviousOpen(open);
    if (!animate || !canPlayMotion()) {
      setPhase('still');
    } else if (canGlide()) {
      setPhase(open ? 'gliding-in' : 'gliding-out');
    } else {
      setPhase(open ? 'entering' : 'leaving');
    }
  }

  useEffect(() => {
    if (phase === 'still') {
      return undefined;
    }
    const timer = window.setTimeout(
      () => setPhase('still'),
      phase === 'leaving' ? DISCLOSURE_EXIT_TIMEOUT_MS : DISCLOSURE_MOTION_MS,
    );
    return () => window.clearTimeout(timer);
  }, [phase]);

  const setBodyRef = useCallback((node: HTMLDivElement | null) => {
    bodyRef.current = node;
    if (typeof forwardedRef === 'function') {
      forwardedRef(node);
    } else if (forwardedRef) {
      (forwardedRef as MutableRefObject<HTMLDivElement | null>).current = node;
    }
  }, [forwardedRef]);

  const isLeaving = phase === 'leaving';
  const isShown = open || isLeaving;
  const hasContent = isShown || keepMounted || phase === 'gliding-out';

  const handleAnimationEnd = (event: AnimationEvent<HTMLDivElement>) => {
    // The rows' entrances bubble here too; only the body's own exit ends it.
    if (isLeaving && event.target === event.currentTarget) {
      setPhase('still');
    }
    onAnimationEnd?.(event);
  };

  return (
    <>
      <div
        {...props}
        ref={setBodyRef}
        className="motion-disclosure"
        hidden={!isShown || undefined}
        data-motion-entering={phase === 'entering' ? '' : undefined}
        data-motion-exit={isLeaving ? '' : undefined}
        // A leaving body is already closed: nothing in it is reachable.
        aria-hidden={isLeaving || undefined}
        {...(isLeaving ? { inert: '' } : {})}
        onAnimationEnd={handleAnimationEnd}
      >
        {hasContent && (
          <div ref={contentRef} className={cn(className) || undefined}>
            {children}
          </div>
        )}
      </div>
      <DisclosureGlide
        open={open}
        glides={phase === 'gliding-in' || phase === 'gliding-out'}
        bodyRef={bodyRef}
        contentRef={contentRef}
      />
    </>
  );
});
DisclosureBody.displayName = 'DisclosureBody';

// ── The glide ──────────────────────────────────────────────────────────────

type DisclosureGlideProps = {
  open: boolean;
  /** Whether the change of `open` in this commit glides. */
  glides: boolean;
  bodyRef: RefObject<HTMLDivElement>;
  contentRef: RefObject<HTMLDivElement>;
};

/**
 * Plays a disclosure's glide; renders nothing. A class because only
 * getSnapshotBeforeUpdate sees the page as it was before React's commit
 * changed it, which is where every row's starting point has to be read: the
 * same commit changes the header too (its chevron, a command's wrapping), and
 * the old position of each row on screen is what makes the glide start
 * exactly where the last frame left it, even in the middle of another glide.
 */
class DisclosureGlide extends Component<DisclosureGlideProps> {
  private glide: Glide | null = null;

  getSnapshotBeforeUpdate(previous: DisclosureGlideProps): GlideSnapshot | null {
    const body = this.props.bodyRef.current;
    if (previous.open === this.props.open || !this.props.glides || !body?.isConnected) {
      return null;
    }
    return takeGlideSnapshot(body, this.props.open ? 'in' : 'out');
  }

  componentDidUpdate(_previous: DisclosureGlideProps, _state: unknown, snapshot: GlideSnapshot | null) {
    if (!snapshot) {
      return;
    }
    // A toggle mid-glide starts the next one from where this one had got to,
    // which the snapshot has already read.
    this.glide?.finish();
    this.glide = startGlide(snapshot, this.props.contentRef);
  }

  componentWillUnmount() {
    this.glide?.finish();
    this.glide = null;
  }

  render() {
    return null;
  }
}

/** A row's place on screen before the change. */
type Landmark = { element: Element; top: number };

type GlideSnapshot = {
  direction: 'in' | 'out';
  body: HTMLElement;
  /** The box that scrolls the body: its visible part is what is moved. */
  scroller: HTMLElement;
  /** The scroller's child holding the body: the transcript itself. */
  flowRoot: HTMLElement;
  /** Where each row on screen around the body was, by its top. */
  tops: Map<Element, number>;
  /** The nearest element before the body and after it: how far each side moved. */
  before: Landmark | null;
  after: Landmark | null;
  /** Closing: the body's box (its clip) and its content's, as they were on screen. */
  bodyRect: DOMRect | null;
  contentRect: DOMRect | null;
  /** Closing: the copy that stays behind, and the offsets of what it had scrolled. */
  copy: HTMLElement | null;
  copyScrolls: Array<[index: number, top: number, left: number]>;
  resumeScrollAnchoring: () => void;
};

/** The running glides, by element they move, so a later glide can take an element over. */
type GlideRun = { release: (element: Element) => void };
const glideByElement = new WeakMap<Element, GlideRun>();

type Glide = { finish: () => void };

/** Matches the fallback entrance (`motion-disclosure-in`): the rows drop this far into place. */
const ENTRANCE_DROP_PX = 6;
/** Matches the fallback exit (`motion-disclosure-out`): the closing rows lift this far. */
const EXIT_LIFT_PX = 4;
/**
 * A body bigger than this is not copied for its exit: the copy would cost
 * more on the first frame than it shows. The rows below still glide.
 */
const MAX_COPIED_ELEMENTS = 4000;
/** Inner scrollers a body may hold (a command's output), whose offsets the copy keeps. */
const SCROLLED_SELECTOR = 'pre, [class*="overflow-"]';
/** If the frame after the commit never comes (a hidden tab), give up on the glide. */
const GLIDE_START_TIMEOUT_MS = 250;
/** The inherited text properties a copy placed outside its own box takes along. */
const INHERITED_TEXT_PROPERTIES = ['color', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'white-space', 'text-align'];

function isViewportScroller(element: Element): boolean {
  return element === document.scrollingElement || element === document.documentElement || element === document.body;
}

function findScroller(body: HTMLElement): HTMLElement {
  for (let node = body.parentElement; node && node !== document.body; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return node;
    }
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/** The element whose siblings are no longer moved: the scroller, or the document's body. */
function containerOf(scroller: HTMLElement): HTMLElement {
  return isViewportScroller(scroller) ? document.body : scroller;
}

/** The part of the window the scroller shows, as viewport y coordinates. */
function visibleSpan(scroller: HTMLElement) {
  if (isViewportScroller(scroller)) {
    return { top: 0, bottom: window.innerHeight };
  }
  const rect = scroller.getBoundingClientRect();
  return { top: Math.max(rect.top, 0), bottom: Math.min(rect.bottom, window.innerHeight) };
}

/**
 * Everything after (or before) the body in the page that its height moves:
 * its siblings, then its parent's, and so on out to the scroller's child, in
 * order of distance. Not the scroller's own children (a sticky strip, an
 * overlay), which the transcript's height does not move.
 */
function* siblingsOutward(body: Element, container: Element, forward: boolean): Generator<Element> {
  for (let node: Element = body; node.parentElement && node.parentElement !== container; node = node.parentElement) {
    for (
      let sibling = forward ? node.nextElementSibling : node.previousElementSibling;
      sibling;
      sibling = forward ? sibling.nextElementSibling : sibling.previousElementSibling
    ) {
      if (!sibling.hasAttribute('data-disclosure-copy')) {
        yield sibling;
      }
    }
  }
}

const hasNoBox = (rect: DOMRect) => rect.width === 0 && rect.height === 0;

/**
 * Turns scroll anchoring off on the scroller while a glide plays. The glide
 * keeps the reader's place itself; Chrome's anchoring would instead pick a
 * row below the body and move the whole view by the body's height. Nested
 * glides share one suspension; the scroller's own value comes back after the
 * last (the transcript sets `none` itself on Safari).
 */
const anchoringSuspensions = new WeakMap<HTMLElement, { count: number; inline: string }>();
function suspendScrollAnchoring(scroller: HTMLElement): () => void {
  const target = isViewportScroller(scroller) ? document.documentElement : scroller;
  const suspension = anchoringSuspensions.get(target);
  if (suspension) {
    suspension.count += 1;
  } else {
    anchoringSuspensions.set(target, { count: 1, inline: target.style.overflowAnchor });
    target.style.overflowAnchor = 'none';
  }
  let resumed = false;
  return () => {
    const current = anchoringSuspensions.get(target);
    if (resumed || !current) {
      return;
    }
    resumed = true;
    current.count -= 1;
    if (current.count === 0) {
      anchoringSuspensions.delete(target);
      target.style.overflowAnchor = current.inline;
    }
  };
}

/** `contain` without paint containment, or null where there is none to lift. */
function withoutPaintContainment(contain: string): string | null {
  if (contain === 'strict') return 'size layout style';
  if (contain === 'content') return 'layout style';
  const tokens = contain.split(/\s+/);
  if (!tokens.includes('paint')) return null;
  return tokens.filter((token) => token !== 'paint').join(' ') || 'none';
}

/**
 * Reads the page before React's commit: where the rows on screen around the
 * body are, and, for a close, the body itself and a lifeless copy of it.
 * Reads layout only; nothing is written but the scroller's anchoring.
 */
function takeGlideSnapshot(body: HTMLElement, direction: 'in' | 'out'): GlideSnapshot | null {
  const scroller = findScroller(body);
  const container = containerOf(scroller);
  let flowRoot: HTMLElement = body;
  while (flowRoot.parentElement && flowRoot.parentElement !== container) {
    flowRoot = flowRoot.parentElement;
  }
  const span = visibleSpan(scroller);
  if (flowRoot.parentElement !== container || span.bottom <= span.top) {
    return null;
  }

  const tops = new Map<Element, number>();
  let after: Landmark | null = null;
  for (const element of siblingsOutward(body, container, true)) {
    const rect = element.getBoundingClientRect();
    if (hasNoBox(rect)) continue;
    after ??= { element, top: rect.top };
    if (rect.top > span.bottom) break;
    if (rect.bottom >= span.top) tops.set(element, rect.top);
  }
  let before: Landmark | null = null;
  for (const element of siblingsOutward(body, container, false)) {
    const rect = element.getBoundingClientRect();
    if (hasNoBox(rect)) continue;
    before ??= { element, top: rect.top };
    if (rect.bottom < span.top) break;
    if (rect.top <= span.bottom) tops.set(element, rect.top);
  }

  let bodyRect: DOMRect | null = null;
  let contentRect: DOMRect | null = null;
  let copy: HTMLElement | null = null;
  const copyScrolls: GlideSnapshot['copyScrolls'] = [];
  const content = body.firstElementChild;
  if (direction === 'out') {
    bodyRect = body.getBoundingClientRect();
    const isOnScreen = bodyRect.bottom > span.top && bodyRect.top < span.bottom;
    if (content && isOnScreen && body.getElementsByTagName('*').length <= MAX_COPIED_ELEMENTS) {
      contentRect = content.getBoundingClientRect();
      copy = makeLifelessCopy(body);
      copy.setAttribute('data-disclosure-copy', '');
      copy.removeAttribute('data-motion-entering');
      copy.removeAttribute('data-motion-exit');
      // A clone starts scrolled to the top; note where each inner list was.
      body.querySelectorAll(SCROLLED_SELECTOR).forEach((element, index) => {
        if (element.scrollTop !== 0 || element.scrollLeft !== 0) {
          copyScrolls.push([index, element.scrollTop, element.scrollLeft]);
        }
      });
    }
  }

  return {
    direction,
    body,
    scroller,
    flowRoot,
    tops,
    before,
    after,
    bodyRect,
    contentRect,
    copy,
    copyScrolls,
    // Before the commit, so the layout that follows it already runs without.
    resumeScrollAnchoring: suspendScrollAnchoring(scroller),
  };
}

function readMotionTokens() {
  const style = getComputedStyle(document.documentElement);
  const duration = (name: string, fallback: number) => {
    const raw = style.getPropertyValue(name).trim();
    const value = parseFloat(raw);
    if (!Number.isFinite(value)) return fallback;
    return raw.endsWith('ms') ? value : raw.endsWith('s') ? value * 1000 : value;
  };
  return {
    glideMs: duration('--motion-slow', 340),
    fadeMs: duration('--motion-base', 240),
    revealMs: duration('--motion-fast', 160),
    ease: style.getPropertyValue('--motion-ease').trim() || 'cubic-bezier(0.32, 0.72, 0, 1)',
  };
}

/**
 * Starts a glide after React's commit. The copy of a closing body goes in at
 * once; the rows are moved in the first frame that lays the page out, from a
 * ResizeObserver callback, which runs after layout and before paint, and
 * after the transcript's own observers. By then anything that scrolls the
 * transcript in answer to the change (following live output to the bottom,
 * Safari's anchoring fallback, the scroll clamping at the end of a shorter
 * page) has done so, and each row's starting point is simply where it was
 * on screen minus where it is now, so none of those shows as a jump either.
 */
function startGlide(snapshot: GlideSnapshot, contentRef: RefObject<HTMLDivElement>): Glide {
  const { direction, body, scroller, copy } = snapshot;
  const container = containerOf(scroller);
  const cleanups: Array<() => void> = [snapshot.resumeScrollAnchoring];
  const animated = new Map<Element, Animation[]>();
  let isFinished = false;

  const removeCopy = () => copy?.remove();
  const run: GlideRun = {
    release: (element) => {
      animated.get(element)?.forEach((animation) => animation.cancel());
      animated.delete(element);
      // Its rows now follow another glide; this copy's clip would not.
      removeCopy();
    },
  };
  const finish = () => {
    if (isFinished) return;
    isFinished = true;
    for (const [element, animations] of animated) {
      animations.forEach((animation) => animation.cancel());
      if (glideByElement.get(element) === run) glideByElement.delete(element);
    }
    animated.clear();
    removeCopy();
    cleanups.splice(0).reverse().forEach((cleanup) => cleanup());
  };

  const play = (element: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) => {
    const animation = element.animate(keyframes, options);
    animated.set(element, [...(animated.get(element) ?? []), animation]);
    glideByElement.set(element, run);
    return animation;
  };
  /** Cancels another glide's motion on `element`, which this one now plays from where it was. */
  const takeOver = (element: Element) => {
    const other = glideByElement.get(element);
    if (other && other !== run) other.release(element);
  };
  const liftPaintContainment = (from: Element | null) => {
    for (let node = from; node && node !== container; node = node.parentElement) {
      if (!(node instanceof HTMLElement)) continue;
      const lifted = withoutPaintContainment(getComputedStyle(node).contain);
      if (lifted === null) continue;
      const inline = node.style.contain;
      node.style.contain = lifted;
      cleanups.push(() => { node.style.contain = inline; });
    }
  };

  if (direction === 'out') {
    // A transcript row contains its paint (`.chat-message`), which would cut
    // off the copy and the rows that start below the row's new bottom edge.
    liftPaintContainment(body.parentElement);
    if (copy) {
      placeCopy(snapshot, copy, container);
    }
  }

  const begin = () => {
    const tokens = readMotionTokens();
    const glide: KeyframeAnimationOptions = { duration: tokens.glideMs, easing: tokens.ease, fill: 'backwards' };
    const span = visibleSpan(scroller);
    const shiftOf = (landmark: Landmark | null) => {
      if (!landmark?.element.isConnected) return null;
      takeOver(landmark.element);
      const rect = landmark.element.getBoundingClientRect();
      return hasNoBox(rect) ? null : landmark.top - rect.top;
    };
    // How far what comes before the body and what comes after it moved on
    // screen: usually 0 and the body's height, but a scroll clamped at the
    // end of the transcript, or one following live output, moves both.
    const beforeShift = shiftOf(snapshot.before) ?? 0;
    const afterShift = shiftOf(snapshot.after) ?? (direction === 'out'
      ? beforeShift + (snapshot.bodyRect?.height ?? 0)
      : beforeShift - body.getBoundingClientRect().height);

    // Everything is read before anything is animated, so starting the glide
    // costs the one layout the change itself needs.
    const slides: Array<[Element, number]> = [];
    const noteSlide = (element: Element, shift: number) => {
      if (Math.abs(shift) >= 0.5 && getComputedStyle(element).position !== 'fixed') slides.push([element, shift]);
    };
    for (const element of siblingsOutward(body, container, true)) {
      takeOver(element);
      const rect = element.getBoundingClientRect();
      if (hasNoBox(rect)) continue;
      const shift = snapshot.tops.has(element) ? snapshot.tops.get(element)! - rect.top : afterShift;
      // Only what is on screen at some point of the glide; rows further down
      // stay where they are, as does everything below them.
      if (rect.top + Math.min(0, shift) > span.bottom) break;
      if (rect.bottom + Math.max(0, shift) >= span.top) noteSlide(element, shift);
    }
    for (const element of siblingsOutward(body, container, false)) {
      takeOver(element);
      const rect = element.getBoundingClientRect();
      if (hasNoBox(rect)) continue;
      const shift = snapshot.tops.has(element) ? snapshot.tops.get(element)! - rect.top : beforeShift;
      if (rect.bottom + Math.max(0, shift) < span.top) break;
      if (rect.top + Math.min(0, shift) <= span.bottom) noteSlide(element, shift);
    }
    const copyContent = direction === 'out' && copy?.isConnected ? copy.firstElementChild : null;
    const copyRect = copyContent ? copy!.getBoundingClientRect() : null;
    const copyContentRect = copyContent?.getBoundingClientRect() ?? null;

    for (const [element, shift] of slides) {
      play(element, [{ translate: `0px ${shift}px` }, { translate: '0px 0px' }], glide);
    }

    const content = contentRef.current;
    if (direction === 'in' && content?.parentElement === body) {
      // The body is a window that rises with the rows below it, so they
      // never cover what it reveals, and its content holds still in it,
      // under the header, dropping the last few pixels into place.
      const inline = body.style.overflow;
      body.style.overflow = 'clip';
      cleanups.push(() => { body.style.overflow = inline; });
      play(body, [{ translate: `0px ${afterShift}px` }, { translate: '0px 0px' }], glide);
      play(content, [{ translate: `0px ${beforeShift - afterShift - ENTRANCE_DROP_PX}px` }, { translate: '0px 0px' }], glide);
      play(content, [{ opacity: 0 }, { opacity: 1 }], { duration: tokens.revealMs, easing: 'ease-out', fill: 'backwards' });
    }

    if (copy && copyContent && copyRect && copyContentRect && snapshot.bodyRect && snapshot.contentRect) {
      // The copy is the same kind of window: its bottom edge goes up with
      // the rows below, while its content stays under the header, lifting a
      // little as it fades, so the rows slide over it.
      const x = snapshot.contentRect.left - copyContentRect.left;
      const fromY = snapshot.bodyRect.bottom - copyRect.bottom;
      const toY = fromY - afterShift;
      const hold: KeyframeAnimationOptions = { ...glide, fill: 'both' };
      play(copy, [{ translate: `${x}px ${fromY}px` }, { translate: `${x}px ${toY}px` }], hold);
      play(copyContent, [
        { translate: `0px ${snapshot.contentRect.top - copyContentRect.top - fromY}px` },
        { translate: `0px ${snapshot.contentRect.top - beforeShift - EXIT_LIFT_PX - copyContentRect.top - toY}px` },
      ], hold);
      // Evenly enough that it is still seen going under the rows.
      play(copy, [{ opacity: 1 }, { opacity: 0 }], { duration: tokens.fadeMs, easing: 'ease-out', fill: 'both' });
    } else {
      removeCopy();
    }

    if (animated.size === 0) {
      finish();
      return;
    }
    // Rows that arrive or leave mid-glide (a streamed reply, a page of older
    // messages, another conversation) are not part of it: stop where things
    // are going, rather than leave a row gliding beside one that is not.
    const mutations = new MutationObserver(finish);
    mutations.observe(snapshot.flowRoot, { childList: true });
    cleanups.push(() => mutations.disconnect());
    const animations = [...animated.values()].flat();
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(finish);
  };

  const observer = new ResizeObserver(() => {
    observer.disconnect();
    window.clearTimeout(startTimeout);
    if (!isFinished) begin();
  });
  const startTimeout = window.setTimeout(finish, GLIDE_START_TIMEOUT_MS);
  cleanups.push(() => {
    observer.disconnect();
    window.clearTimeout(startTimeout);
  });
  observer.observe(isViewportScroller(scroller) ? document.documentElement : scroller);

  return { finish };
}

/**
 * Puts a closing body's copy where the body was, out of the flow. Next to the
 * body, so it is styled as the body was, unless something between them and
 * the transcript clips its overflow (a card's rounded corners): the copy goes
 * after the outermost such box, with the text styles it inherited there.
 */
function placeCopy(snapshot: GlideSnapshot, copy: HTMLElement, container: Element) {
  const { body, bodyRect } = snapshot;
  let placeAfter: Element = body;
  for (let node = body.parentElement; node && node !== container; node = node.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(node);
    const clips = (overflow: string) => overflow !== '' && overflow !== 'visible';
    if (clips(overflowX) || clips(overflowY)) placeAfter = node;
  }
  if (placeAfter !== body && body.parentElement) {
    const inherited = getComputedStyle(body.parentElement);
    for (const property of INHERITED_TEXT_PROPERTIES) {
      copy.style.setProperty(property, inherited.getPropertyValue(property));
    }
  }
  copy.hidden = false;
  copy.style.position = 'absolute';
  copy.style.width = `${bodyRect?.width ?? 0}px`;
  copy.style.margin = '0';
  copy.style.overflow = 'clip';
  placeAfter.after(copy);
  const scrolled = copy.querySelectorAll(SCROLLED_SELECTOR);
  for (const [index, top, left] of snapshot.copyScrolls) {
    const element = scrolled[index];
    if (element) {
      element.scrollTop = top;
      element.scrollLeft = left;
    }
  }
}
